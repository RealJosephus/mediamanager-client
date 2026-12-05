#!/usr/bin/env bash
set -euo pipefail

# The runner can recreate the KVM device between the phone and television guests.
printf 'KERNEL=="kvm", OWNER="%s", GROUP="kvm", MODE="0660"\n' "$(id -un)" \
  | sudo tee /etc/udev/rules.d/99-mediamanager-kvm.rules >/dev/null
sudo udevadm control --reload-rules
sudo udevadm trigger --name-match=kvm
sudo udevadm settle
sudo setfacl -m "u:$(id -un):rw" /dev/kvm
python3 - <<'PY'
import fcntl
import os

fd = os.open("/dev/kvm", os.O_RDWR | os.O_CLOEXEC)
try:
    assert fcntl.ioctl(fd, 0xAE00) == 12, "Unexpected KVM API version"
finally:
    os.close(fd)
PY
emulator -accel-check
