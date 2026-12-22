import tempfile
import unittest
from pathlib import Path

from android_host_core import crash_worker, emulator_summary
from linux_core import crash_module, fault_evidence


class HostModuleTest(unittest.TestCase):
    def test_environment_uses_known_versions_and_flags_only(self):
        cpu = b"vendor_id\t: AuthenticAMD\nserial: private\nflags\t: avx2 avx avx512f_fake\n"
        log = (b"INFO | Android emulator version 37.3.10.0 (build_id 16970787) (CL:private)\n"
               b"INFO | Selecting Vulkan device: SwiftShader Device (Subzero), Version: 1.3.0\n"
               b"INFO | Graphics API Version OpenGL ES 3.0 (OpenGL ES 3.0 SwiftShader 4.0.0.1)\n"
               b"INFO | Emulator at /private/logs\n")
        self.assertEqual(emulator_summary(log, cpu), "emulator 37.3.10.0/16970787, Vulkan SwiftShader 1.3.0, "
                         "GLES SwiftShader 4.0.0.1, AMD, avx, avx2")
        self.assertEqual(emulator_summary(b"Android emulator version private", b"vendor_id: private\n"), "unreported")
        self.assertEqual(emulator_summary(b"", b"vendor_id: GenuineIntel\nflags: avx512f"), "Intel, avx512f")

    def test_worker_does_not_expose_names_or_attribute_a_fault_to_a_loaded_library(self):
        with tempfile.TemporaryDirectory() as root:
            task = Path(root)
            self.assertEqual(crash_worker(task), "worker unavailable")
            (task / "maps").write_text("70008000-7000a000 r-xp 0 fd:00 10 /private/libvk_swiftshader.so\n")
            for name, category in [
                ("Thread<03>", "Marl-style worker"), ("CPU 0/KVM", "KVM vCPU"),
                ("CPU 23/TCG", "TCG vCPU"), ("qemu-system-x86", "QEMU worker"),
                ("Queue<0x1af>", "queue-style worker"), ("Queue<0x1234fed", "queue-style worker"),
                ("Queue<0x123", "unclassified worker"), ("Queue<private>", "unclassified worker"),
                ("Thread<private>", "unclassified worker"), ("other\nprivate", "unclassified worker"),
            ]:
                (task / "comm").write_text(name + "\n")
                self.assertEqual(crash_worker(task), category + ", SwiftShader mapped")
            (task / "maps").write_text("70008000-7000a000 r-xp 0 fd:00 10 /libvk_swiftshader.so.other\n")
            self.assertEqual(crash_worker(task), "unclassified worker")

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
                ("/private/mediamanager-desktop", "mediamanager-desktop+0x4345"),
                ("/private/qemu-system-x86_64", "qemu-system-x86_64+0x4345"),
                ("/private/application data/other", "other executable mapping"),
                ("", "anonymous executable mapping"),
            ]:
                (task / "maps").write_text("70008000-7000a000 rw-p 0 00:00 1 /private/data\n" + mapping + " " + path)
                self.assertEqual(crash_module(task), expected)

    def test_only_a_live_dump_is_reported_across_process_threads(self):
        with tempfile.TemporaryDirectory() as root:
            process = Path(root)
            task = process / "task" / "22"
            task.mkdir(parents=True)
            (process / "task" / "23").mkdir()
            fields = ["D"] + ["0"] * 27
            fields[6] = str(0x200)
            fields[27] = str(0x70008345)
            (task / "stat").write_text("22 (worker) " + " ".join(fields))
            (task / "maps").write_text("70008000-7000a000 r-xp 0 fd:00 10 /private/libmpv.so.2\n")
            (process / "status").write_text("CoreDumping:\t0\n")
            self.assertIsNone(fault_evidence(process))
            (process / "status").write_text("CoreDumping:\t1\n")
            self.assertEqual(fault_evidence(process), "libmpv.so.2+0x345")
            self.assertEqual(fault_evidence(process, lambda _: "thread"), "libmpv.so.2+0x345 (thread)")


if __name__ == "__main__":
    unittest.main()
