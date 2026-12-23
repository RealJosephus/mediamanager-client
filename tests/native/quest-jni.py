"""Exercise the JNI contract on real D8 output and each NDK target."""
import os
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
import quest_jni as jni


class QuestBridge(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        analyzer = Path(os.environ["ANDROID_HOME"]) / "cmdline-tools/latest/bin/apkanalyzer"
        cls.name = "QuestActivity"
        cls.smali = jni.bytecode(analyzer, work / "bridge.apk", cls.name)
        cls.calls = jni.callbacks()
        cls.native = jni.prototypes(work / "java-arm64-v8a/headers", cls.name)
        cls.symbols = jni.exports(work / "arm64-v8a/libmediamanager_quest.so")

    def test_jni(self):
        self.assertSetEqual(set(self.calls), {
            "prepareControls", "drawControls", "startVideo", "stopVideo", "presentVideo", "shouldExit", "recordDepth",
        })
        self.assertSetEqual(set(self.native), {"probeDepth", "probeCompute", "runMovie"})
        for abi in ("arm64-v8a", "x86_64", "armeabi-v7a"):
            with self.subTest(abi=abi):
                symbols = jni.exports(work / abi / "libmediamanager_quest.so")
                declarations = jni.prototypes(work / ("java-" + abi) / "headers", self.name)
                self.assertEqual(self.native, declarations)
                jni.check_methods(self.name, self.smali, symbols, declarations, self.calls)

    def test_stale_bytecode(self):
        for old, new, error in [
            ("recordDepth(JJ)V", "renamed(JJ)V", "callbacks"),
            ("drawControls(Landroid/view/Surface;FFI)I", "drawControls(Landroid/view/Surface;FFI)Z", "callbacks"),
            ("runMovie(IIF", "runMovie(IID", "native methods"),
            ("native runMovie(", "static native runMovie(", "receiver"),
        ]:
            with self.subTest(old=old):
                self.assertIn(old, self.smali)
                with self.assertRaisesRegex(ValueError, error):
                    jni.check_methods(self.name, self.smali.replace(old, new), self.symbols, self.native, self.calls)

    def test_missing_symbol(self):
        removed = self.symbols - {"Java_dev_mediamanager_playback_QuestActivity_probeCompute"}
        with self.assertRaisesRegex(ValueError, "exports"):
            jni.check_methods(self.name, self.smali, removed, self.native, self.calls)


if __name__ == "__main__":
    work = Path(sys.argv.pop(1))
    unittest.main(verbosity=2)
