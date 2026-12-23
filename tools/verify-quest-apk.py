"""Check the merged Android manifest and the JNI surface of the packaged client."""
import json
from pathlib import Path
import sys
import quest_jni
import quest_manifest


quest_manifest.read_apk(sys.argv[1], sys.argv[2] if len(sys.argv) == 3 else None)
print("Verified APK panel, immersive handoff, Horizon OS SDK levels, stream service and OpenXR discovery")
bridge = quest_jni.verify(sys.argv[1], quest_manifest.analyzer, Path(__file__).resolve().parents[1] / ".test-input/quest")
if len(sys.argv) == 3:
    Path(sys.argv[2]).with_name("android-quest-jni.json").write_text(json.dumps(bridge, indent=2) + "\n", encoding="utf-8")
