import tempfile
import unittest
from pathlib import Path

from android_host_core import crash_module


class HostModuleTest(unittest.TestCase):
    def test_only_the_faulting_thread_reports_a_relative_module_offset(self):
        with tempfile.TemporaryDirectory() as root:
            task = Path(root)
            fields = ["S"] + ["0"] * 27
            fields[27] = str(0x70008345)
            stat = task / "stat"
            stat.write_text("45 (render ) thread) " + " ".join(fields))
            self.assertIsNone(crash_module(task))
            fields[6] = str(0x200 | 0x400000)
            stat.write_text("45 (render ) thread) " + " ".join(fields))
            mapping = "70008000-7000a000 r-xp 00004000 fd:00 10"
            for path, expected in [
                ("/private/SDK/libGLESv2.so", "libGLESv2.so+0x4345"),
                ("/private/libc.so.6", "libc.so.6+0x4345"),
                ("/private/qemu-system-x86_64", "qemu-system-x86_64+0x4345"),
                ("/private/application data/other", "other executable mapping"),
                ("", "anonymous executable mapping"),
            ]:
                (task / "maps").write_text("70008000-7000a000 rw-p 0 00:00 1 /private/data\n" + mapping + " " + path)
                self.assertEqual(crash_module(task), expected)


if __name__ == "__main__":
    unittest.main()
