import hashlib
import subprocess
import sys
from pathlib import Path


def install_apk(apk, package):
    checksum = hashlib.sha256()
    with Path(apk).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            checksum.update(block)
    digest = checksum.hexdigest()
    remote = f"/data/local/tmp/{package}-{digest}.apk"
    try:
        for attempt in range(3):
            subprocess.run(["adb", "wait-for-device"], check=True, timeout=30)
            # A transport reset can lose the final push acknowledgement after all bytes arrived.
            try:
                subprocess.run(["adb", "push", "-Z", str(apk), remote], timeout=120)
            except subprocess.TimeoutExpired:
                print("Checking the staged APK after a transfer timeout", flush=True)
            subprocess.run(["adb", "wait-for-device"], check=True, timeout=30)
            staged = subprocess.run(["adb", "shell", "sha256sum", remote], capture_output=True, text=True, timeout=30)
            if staged.returncode == 0 and staged.stdout.split()[:1] == [digest]:
                break
            print(f"Transfer {attempt + 1} did not deliver the complete {package} APK", flush=True)
        else:
            subprocess.run(["adb", "shell", "df", "-h", "/data"], timeout=10)
            raise RuntimeError(f"The emulator did not receive the complete {package} APK")

        installed = subprocess.check_output(["adb", "shell", "pm", "install", "-r", remote], text=True, timeout=120)
        if "Success" not in installed.splitlines():
            raise RuntimeError(f"Could not install {package}: {installed.strip()}")
        location = subprocess.check_output(["adb", "shell", "pm", "path", package], text=True, timeout=15)
        if not any(line.startswith("package:") for line in location.splitlines()):
            raise RuntimeError(f"Package manager did not register {package}: {location.strip()}")
    finally:
        try:
            subprocess.run(["adb", "shell", "rm", "-f", remote], capture_output=True, timeout=5)
        except subprocess.TimeoutExpired:
            pass


if __name__ == "__main__":
    install_apk(*sys.argv[1:])
