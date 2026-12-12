import hashlib
import json
import runpy
import tempfile
from pathlib import Path
import unittest
import zipfile


soak = runpy.run_path(str(Path(__file__).with_name("quest-depth-soak.py")))


def sample(second):
    pts = (second + 1) * 1_000_000
    queued = 90_000_000_000 + pts * 1000
    return dict(sessionNs=10, uptimeNs=queued, audioSampleNs=queued + 4_000_000, audioSampleSpanNs=80_000,
                pictureQueuedNs=queued, audioPtsUs=pts + 5000, picturePtsUs=pts, depthPtsUs=pts - 16_666,
                audioDelayUs=16_666, userAudioDelayUs=0, subtitleDelayUs=-83_334, userSubtitleDelayUs=-100_000,
                inverseDepthLow=0.1, inverseDepthHigh=0.6 + 0.1 * (second % 2),
                plugin="zipdepth", modelWidth=512, modelHeight=288, hardwareDecoder="mediacodec",
                sourceWidth=1920, sourceHeight=1080, depthActive=True, discontinuities=0, lateResults=second // 20,
                totalInferenceMs=second * 25 * 15, maxInferenceMs=20, totalPresentationThreadMs=second * 90 * 2,
                totalDeliveryMs=second * 60 * 17, maxDeliveryMs=22,
                periodUs=16_666, maxDepthAgeUs=16_666, cuts=second // 5, paused=False, interruptions=0,
                xrFrames=second * 90 + 1, captured=second * 60 + 1, submitted=second * 25 + 1,
                completed=second * 25 + 1, eyePairs=second * 60 + 1, monoPairs=second // 5, thermalStatus=1)


def release(work):
    apk = Path(work) / "fixture.apk"
    path = Path(work) / "build-manifest.json"
    files = {"AndroidManifest.xml": b"app", "classes.dex": b"dex", "assets/spatial-depth/plugin/manifest.json": b"{}"}
    for library in ("mediamanager_quest", "mediamanager_depth", "ncnn", "openxr_loader", "mpv"):
        files[f"lib/arm64-v8a/lib{library}.so"] = library.encode()
    with zipfile.ZipFile(apk, "w") as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    manifest = dict(schemaVersion=1, target="android-quest", hosts=["tauri-android", "tauri-quest"],
                    variant="arm64-v8a", clientRevision="c" * 40,
                    product={"sha256": hashlib.sha256(apk.read_bytes()).hexdigest()},
                    members={name: {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
                             for name, data in files.items()})
    path.write_text(json.dumps(manifest), encoding="utf-8")
    return apk, path, files


class ObservationTests(unittest.TestCase):
    def test_build_matches_all_assets_before_and_after_signing(self):
        with tempfile.TemporaryDirectory() as work:
            apk, path, files = release(work)
            expected = soak["release_identity"](apk, path)
            self.assertEqual(expected["memberCount"], len(files))
            with zipfile.ZipFile(apk, "a") as archive:
                for name in ("MANIFEST.MF", "MY_KEY.SF", "MY_KEY.RSA"):
                    archive.writestr("META-INF/" + name, b"signing metadata")
            self.assertNotEqual(hashlib.sha256(apk.read_bytes()).hexdigest(), expected["productSha256"])
            self.assertEqual(soak["release_identity"](apk, path), expected)
            for changed in ({**files, "classes.dex": b"bad"}, {**files, "META-INF/other.dex": b"x"},
                            {**files, "assets/plugin.js": b"x"}, {k: v for k, v in files.items() if not k.startswith("assets/")}):
                with zipfile.ZipFile(apk, "w") as archive:
                    for name, data in changed.items():
                        archive.writestr(name, data)
                with self.assertRaisesRegex(ValueError, "member"):
                    soak["release_identity"](apk, path)
            apk, path, _ = release(work)
            original = json.loads(path.read_bytes())
            for override in (dict(variant="x86_64"), dict(target="android"), dict(clientRevision="main"), dict(members={})):
                path.write_text(json.dumps({**original, **override}), encoding="utf-8")
                with self.assertRaises(ValueError):
                    soak["release_identity"](apk, path)

    def test_requires_full_device_elapsed_time_and_measures_audio_at_the_queue(self):
        run = soak["Observation"]()
        for i in range(1800):
            self.assertFalse(run.add(sample(i)))
        self.assertTrue(run.add(sample(1800)))
        result = run.result()
        self.assertEqual(result["elapsedSeconds"], 1800)
        self.assertEqual(result["movieSeconds"], 1800)
        self.assertEqual(result["audioSeconds"], 1800)
        soak["check_result"](result)
        self.assertEqual(result["meanImportInferenceTransferMs"], 15)
        self.assertEqual(result["meanPresentationThreadMsPerXrFrame"], 2)
        self.assertEqual(result["meanCaptureToQueueMs"], 17)
        self.assertEqual(result["audioDelayUs"], 16666)
        self.assertEqual(result["subtitleDelayUs"], -83334)
        self.assertEqual(result["framesPerSecond"]["completed"], 25)
        self.assertEqual(result["stereoPairs"], 1800 * 60 - 360)
        self.assertEqual(result["depthRangeChanges"], 1800)
        self.assertEqual(result["nonflatDepthSamples"], 1801)
        self.assertEqual(result["maxAbsoluteAudioToQueueUs"], 1000)
        self.assertEqual(result["maxAbsoluteAudioToQueueWithReadUncertaintyUs"], 1040)
        self.assertIsNotNone(soak["LOG_LINE"].match('1796900000.123  3456  3457 D MMDepthSoak: {"sessionNs":10}'))

    def test_waits_for_both_media_clocks_even_within_the_sync_tolerance(self):
        for clock, name in (("audioPtsUs", "audio"), ("picturePtsUs", "video")):
            with self.subTest(clock=clock):
                run = soak["Observation"]()
                for second in range(0, 1800, 3):
                    self.assertFalse(run.add(sample(second)))
                row = sample(1800)
                row[clock] -= 2000
                self.assertFalse(run.add(row))
                with self.assertRaisesRegex(ValueError, "Incomplete " + name):
                    soak["check_result"](run.result())
                self.assertTrue(run.add(sample(1801)))
                soak["check_result"](run.result())

    def test_rejects_flat_or_stale_depth_despite_advancing_clocks(self):
        for high in (0.1, 0.9):
            run = soak["Observation"]()
            for second in range(0, 1801, 3):
                run.add({**sample(second), "inverseDepthHigh": high})
            with self.assertRaisesRegex(ValueError, "non-flat depth"):
                soak["check_result"](run.result())

    def test_rejects_restarts_stalled_inference_and_unmeasured_clocks(self):
        for change in (dict(sessionNs=20), dict(uptimeNs=sample(9)["uptimeNs"]), dict(audioPtsUs=None),
                       dict(completed=1), dict(monoPairs=60), dict(depthPtsUs=0), dict(interruptions=1),
                       dict(discontinuities=1, cuts=1), dict(depthActive=False), dict(sourceWidth=3840),
                       dict(audioDelayUs=0), dict(subtitleDelayUs=-100_000), dict(userSubtitleDelayUs=None),
                       dict(inverseDepthLow=-1), dict(inverseDepthHigh=0), dict(inverseDepthHigh=float("nan")),
                       dict(submitted=999), dict(thermalStatus=-1), dict(totalInferenceMs=float("nan"))):
            with self.subTest(change=change):
                run = soak["Observation"]()
                run.add(sample(0))
                with self.assertRaises(ValueError):
                    run.add({**sample(1), **change})

    def test_receipt_requires_same_process_complete_run_and_correct_apk(self):
        with tempfile.TemporaryDirectory() as work:
            apk, manifest, _ = release(work)
            with zipfile.ZipFile(apk, "a") as archive:
                archive.writestr("META-INF/CERT.RSA", b"signing metadata")
            properties = {"ro.product.device": "eureka", "ro.product.model": "Quest 3",
                          "ro.product.manufacturer": "Meta", "ro.kernel.qemu": "", "ro.boot.qemu": ""}
            records = [dict(kind="device", properties=properties, release=soak["release_identity"](apk, manifest),
                            apkSha256=[hashlib.sha256(apk.read_bytes()).hexdigest()])]
            run = soak["Observation"]()
            for second in range(0, 1801, 3):
                row = sample(second)
                records.append(dict(kind="sample", pid="456", **row))
                run.add(row)
            records.extend([dict(kind="summary", **run.result()), dict(kind="complete", process=soak["PROCESS"])])
            path = Path(work) / "fixture.jsonl"

            def verify(rows):
                path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
                return soak["verify"](path, apk, manifest)

            self.assertEqual(verify(records), run.result())
            with self.assertRaisesRegex(ValueError, "release manifest"):
                soak["verify"](path, apk)
            with self.assertRaisesRegex(ValueError, "Release evidence"):
                verify([{**records[0], "release": {}}, *records[1:]])
            with self.assertRaisesRegex(ValueError, "complete"):
                verify(records[:-1])
            with self.assertRaisesRegex(ValueError, "process changed"):
                verify([records[0], records[1], {**records[2], "pid": "457"}])
            with self.assertRaisesRegex(ValueError, "summary"):
                verify(records[:-2] + [{**records[-2], "samples": 1}, records[-1]])
            with self.assertRaisesRegex(ValueError, "timeline jumped"):
                verify([records[0], records[1], {**records[2], "discontinuities": 1}])
            apk.write_bytes(b"other")
            with self.assertRaisesRegex(ValueError, "differs"):
                verify(records)


if __name__ == "__main__":
    unittest.main()
