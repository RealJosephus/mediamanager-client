import hashlib
import json
import runpy
import tempfile
from pathlib import Path
import unittest


soak = runpy.run_path(str(Path(__file__).with_name("quest-depth-soak.py")))


def sample(second):
    pts = (second + 1) * 1_000_000
    queued = 90_000_000_000 + pts * 1000
    return dict(sessionNs=10, uptimeNs=queued, audioSampleNs=queued + 4_000_000, audioSampleSpanNs=80_000,
                pictureQueuedNs=queued, audioPtsUs=pts + 5000, picturePtsUs=pts, depthPtsUs=pts - 16_666,
                plugin="zipdepth", modelWidth=512, modelHeight=288, hardwareDecoder="mediacodec",
                sourceWidth=1920, sourceHeight=1080, depthActive=True, discontinuities=0, lateResults=second // 20,
                totalInferenceMs=second * 25 * 15, maxInferenceMs=20, totalPresentationThreadMs=second * 90 * 2,
                totalDeliveryMs=second * 60 * 17, maxDeliveryMs=22,
                periodUs=16_666, maxDepthAgeUs=16_666, cuts=second // 5, paused=False, interruptions=0,
                xrFrames=second * 90 + 1, captured=second * 60 + 1, submitted=second * 25 + 1,
                completed=second * 25 + 1, eyePairs=second * 60 + 1, monoPairs=second // 5, thermalStatus=1)


class ObservationTests(unittest.TestCase):
    def test_requires_full_device_elapsed_time_and_measures_audio_at_the_queue(self):
        run = soak["Observation"]()
        for i in range(1800):
            self.assertFalse(run.add(sample(i)))
        self.assertTrue(run.add(sample(1800)))
        result = run.result()
        self.assertEqual(result["elapsedSeconds"], 1800)
        self.assertEqual(result["meanImportInferenceTransferMs"], 15)
        self.assertEqual(result["meanPresentationThreadMsPerXrFrame"], 2)
        self.assertEqual(result["meanCaptureToQueueMs"], 17)
        self.assertEqual(result["framesPerSecond"]["completed"], 25)
        self.assertEqual(result["stereoPairs"], 1800 * 60 - 360)
        self.assertEqual(result["maxAbsoluteAudioToQueueUs"], 1000)
        self.assertEqual(result["maxAbsoluteAudioToQueueWithReadUncertaintyUs"], 1040)
        self.assertIsNotNone(soak["LOG_LINE"].match('1796900000.123  3456  3457 D MMDepthSoak: {"sessionNs":10}'))

    def test_rejects_restarts_stalled_inference_and_unmeasured_clocks(self):
        for change in (dict(sessionNs=20), dict(uptimeNs=sample(9)["uptimeNs"]), dict(audioPtsUs=None),
                       dict(completed=1), dict(monoPairs=60), dict(depthPtsUs=0), dict(interruptions=1),
                       dict(discontinuities=1, cuts=1), dict(depthActive=False), dict(sourceWidth=3840),
                       dict(submitted=999), dict(thermalStatus=-1), dict(totalInferenceMs=float("nan"))):
            with self.subTest(change=change):
                run = soak["Observation"]()
                run.add(sample(0))
                with self.assertRaises(ValueError):
                    run.add({**sample(1), **change})

    def test_receipt_requires_same_process_complete_run_and_correct_apk(self):
        with tempfile.TemporaryDirectory() as work:
            apk = Path(work) / "fixture.apk"
            apk.write_bytes(b"fixture")
            properties = {"ro.product.device": "eureka", "ro.product.model": "Quest 3",
                          "ro.product.manufacturer": "Meta", "ro.kernel.qemu": "", "ro.boot.qemu": ""}
            records = [dict(kind="device", properties=properties,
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
                return soak["verify"](path, apk)

            self.assertEqual(verify(records), run.result())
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
