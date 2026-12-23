import copy
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

manifest, loader = map(Path, sys.argv[1:])
android = "{http://schemas.android.com/apk/res/android}"
meta = "{http://schemas.meta.com/metavr-sdk}"
ET.register_namespace("android", android[1:-1])
ET.register_namespace("metavr", meta[1:-1])
ET.register_namespace("tools", "http://schemas.android.com/tools")
tree = ET.parse(manifest)
root = tree.getroot()


def named(parent, tag, name, **attributes):
    item = next((child for child in parent.findall(tag) if child.get(android + "name") == name), None)
    if item is None:
        item = ET.SubElement(parent, tag, {android + "name": name})
    for key, value in attributes.items():
        item.set(android + key, value)
    return item


app = root.find("application")
app.set(android + "usesCleartextTraffic", "true")
named(root, "uses-permission", "android.permission.INTERNET")
named(root, "uses-permission", "android.permission.ACCESS_NETWORK_STATE")
panel = next(activity for activity in app.findall("activity") if activity.get(android + "name", "").endswith(".MainActivity"))
launcher = next(f for f in panel.findall("intent-filter")
                if any(c.get(android + "name") == "android.intent.category.LAUNCHER" for c in f.findall("category")))
named(launcher, "category", "android.intent.category.DEFAULT")
named(launcher, "category", "com.oculus.intent.category.2D")
named(root, "uses-feature", "android.hardware.vr.headtracking", required="false", version="1")
named(root, "uses-feature", "com.oculus.feature.PASSTHROUGH", required="false")
if root.find(meta + "uses-metavr-sdk") is None:
    ET.SubElement(root, meta + "uses-metavr-sdk", {meta + "minSdkVersion": "69", meta + "targetSdkVersion": "207"})
loader_root = ET.parse(loader).getroot()
for item in loader_root.findall("uses-permission"):
    name = item.get(android + "name")
    if not name:
        continue
    permission = named(root, "uses-permission", name)
    for attr_key, attr_value in item.attrib.items():
        if attr_key != android + "name":
            permission.set(attr_key, attr_value)
queries = root.find("queries")
if queries is None:
    queries = ET.SubElement(root, "queries")
for item in loader_root.findall("queries/*"):
    if not any(child.tag == item.tag and child.attrib == item.attrib and
               [a.attrib for a in child] == [a.attrib for a in item] for child in queries):
        queries.append(copy.deepcopy(item))

named(app, "service", "dev.mediamanager.playback.QuestStreamService", exported="false")
immersive = named(app, "activity", "dev.mediamanager.playback.QuestActivity", exported="false",
                  process=":immersive", screenOrientation="landscape",
                  configChanges="orientation|screenSize|smallestScreenSize|keyboard|keyboardHidden|navigation|screenLayout|density|uiMode")
intent = immersive.find("intent-filter")
if intent is None:
    intent = ET.SubElement(immersive, "intent-filter")
named(intent, "action", "android.intent.action.MAIN")
for name in ("android.intent.category.DEFAULT", "com.oculus.intent.category.VR",
             "org.khronos.openxr.intent.category.IMMERSIVE_HMD"):
    named(intent, "category", name)
tree.write(manifest, encoding="utf-8", xml_declaration=True)
