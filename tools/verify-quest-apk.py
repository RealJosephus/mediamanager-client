"""Check the merged Android manifest and the JNI surface of the packaged client."""
import json
import os
from pathlib import Path
import subprocess
import sys
import xml.etree.ElementTree as ET
import quest_jni


android = "{http://schemas.android.com/apk/res/android}"
tool = Path(os.environ["ANDROID_HOME"]) / "cmdline-tools/latest/bin/apkanalyzer"
manifest = subprocess.check_output([tool, "manifest", "print", sys.argv[1]])
if len(sys.argv) == 3:
    Path(sys.argv[2]).write_bytes(manifest)
root = ET.fromstring(manifest)
app = root.find("application")
package = root.attrib["package"]


def component(kind, name):
    def canonical(value):
        if value.startswith("."):
            return package + value
        return value if "." in value else package + "." + value

    matches = [node for node in app.findall(kind) if canonical(node.attrib[android + "name"]) == name]
    if len(matches) != 1:
        raise ValueError(f"Expected exactly one {kind} for {name}, found {len(matches)}")
    return matches[0]


def check_entry(activity, expected):
    for entry in activity.findall("intent-filter"):
        actions = {node.attrib[android + "name"] for node in entry.findall("action")}
        categories = {node.attrib[android + "name"] for node in entry.findall("category")}
        if "android.intent.action.MAIN" in actions and expected <= categories:
            return
    raise ValueError(f"Missing movie entry point: {expected}")


panel = component("activity", package + ".MainActivity")
immersive = component("activity", "dev.mediamanager.playback.QuestActivity")
owner = component("service", "dev.mediamanager.playback.QuestStreamService")
default_process = app.get(android + "process", package)
panel_process = panel.get(android + "process", default_process)
if owner.get(android + "process", default_process) != panel_process:
    raise ValueError("The bound stream service must live in the library process")
if immersive.get(android + "process") != ":immersive" or panel_process in (":immersive", package + ":immersive"):
    raise ValueError("The immersive activity must have its own private process")
if owner.get(android + "exported") != "false" or immersive.get(android + "exported") != "false":
    raise ValueError("The decoder and library binding must both be private")
if owner.findall("intent-filter") or owner.get(android + "isolatedProcess") == "true":
    raise ValueError("The stream lease must use an explicit connection to its owner")
check_entry(panel, {"android.intent.category.LAUNCHER", "com.oculus.intent.category.2D"})
check_entry(immersive, {"com.oculus.intent.category.VR", "org.khronos.openxr.intent.category.IMMERSIVE_HMD"})
permissions = {node.get(android + "name") for node in root.findall("uses-permission")}
for required in ("android.permission.INTERNET", "org.khronos.openxr.permission.OPENXR",
                 "org.khronos.openxr.permission.OPENXR_SYSTEM"):
    if required not in permissions:
        raise ValueError(f"Missing headset permission {required}")
features = {node.get(android + "name"): node.get(android + "required") for node in root.findall("uses-feature")}
for optional in ("android.hardware.vr.headtracking", "com.oculus.feature.PASSTHROUGH"):
    if features.get(optional) != "false":
        raise ValueError(f"Expected optional Android feature {optional}")
print("Verified APK panel, private library service, separate immersive activity and OpenXR declarations")
bridge = quest_jni.verify(sys.argv[1], tool, Path(__file__).resolve().parents[1] / ".test-input/quest")
if len(sys.argv) == 3:
    Path(sys.argv[2]).with_name("android-quest-jni.json").write_text(json.dumps(bridge, indent=2) + "\n", encoding="utf-8")
