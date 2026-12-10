import runpy
from pathlib import Path
import unittest


soak = runpy.run_path(str(Path(__file__).with_name("quest-depth-soak.py")))


def sample(second):
    pts = (second + 1) * 1_000_000
    queued = 90_000_000_000 + pts * 1000
    return dict(sessionNs=10, uptimeNs=queued, audioSampleNs=queued + 4_000_000, audioSampleSpanNs=80_000,
                pictureQueuedNs=queued, audioPtsUs=pts + 5000, picturePtsUs=pts, depthPtsUs=pts - 16_666,
                plugin="zipdepth", modelWidth=512, modelHeight=288, hardwareDecoder="mediacodec",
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
        self.assertEqual(result["maxAbsoluteAudioToQueueUs"], 1000)
        self.assertEqual(result["maxAbsoluteAudioToQueueWithReadUncertaintyUs"], 1040)
        self.assertIsNotNone(soak["LOG_LINE"].match('1796900000.123  3456  3457 D MMDepthSoak: {"sessionNs":10}'))

    def test_rejects_restarts_stalled_inference_and_unmeasured_clocks(self):
        for change in (dict(sessionNs=20), dict(uptimeNs=sample(9)["uptimeNs"]), dict(audioPtsUs=None),
                       dict(completed=1), dict(monoPairs=60), dict(depthPtsUs=0), dict(interruptions=1)):
            with self.subTest(change=change):
                run = soak["Observation"]()
                run.add(sample(0))
                with self.assertRaises(ValueError):
                    run.add({**sample(1), **change})


if __name__ == "__main__":
    unittest.main()
