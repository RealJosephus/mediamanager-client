"""Verify that adding immersive playback preserves the existing Android panel and queries."""
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path
import os

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
import quest_manifest

android = "{http://schemas.android.com/apk/res/android}"
meta = "{http://schemas.meta.com/metavr-sdk}"


def names(parent, path):
    return [child.attrib[android + "name"] for child in parent.findall(path)]


with tempfile.TemporaryDirectory() as work:
    manifest = Path(work) / "AndroidManifest.xml"
    manifest.write_text("""<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="dev.mediamanager.client">
      <uses-feature android:name="android.hardware.camera" android:required="false"/>
      <queries><intent><action android:name="android.intent.action.VIEW"/></intent></queries>
      <application><activity android:name=".MainActivity" android:exported="true">
        <intent-filter><action android:name="android.intent.action.MAIN"/>
          <category android:name="android.intent.category.LAUNCHER"/></intent-filter>
      </activity></application></manifest>""", encoding="utf-8")
    configure = [sys.executable, "tools/configure-quest-app.py", manifest, sys.argv[1]]
    subprocess.run(configure, check=True)
    first = manifest.read_bytes()
    subprocess.run(configure, check=True)
    assert manifest.read_bytes() == first
    root = ET.fromstring(first)
    quest_manifest.validate(root)
    home = Path(os.environ["ANDROID_HOME"])
    apk = Path(work) / "manifest.apk"
    subprocess.run([home / "build-tools/36.0.0/aapt2", "link", "-I", home / "platforms/android-36/android.jar",
                    "--manifest", manifest, "--min-sdk-version", "24", "--target-sdk-version", "36", "-o", apk], check=True)
    quest_manifest.read_apk(apk)
    # Match the representation printed for the packaged Tauri arm64 APK.
    linked = ET.fromstring(first)
    linked.find(meta + "uses-metavr-sdk").tag = "uses-metavr-sdk"
    linked.find("application/activity[2]").set(android + "screenOrientation", "0")
    quest_manifest.validate(linked, linked=True)
    for damage in ("numeric-portrait", "wrong-namespace", "duplicate-sdk"):
        changed = ET.fromstring(ET.tostring(linked))
        sdk = changed.find("uses-metavr-sdk")
        if damage == "numeric-portrait":
            changed.find("application/activity[2]").set(android + "screenOrientation", "1")
        elif damage == "wrong-namespace":
            sdk.set("minSdkVersion", sdk.attrib.pop(meta + "minSdkVersion"))
        else:
            ET.SubElement(changed, meta + "uses-metavr-sdk", sdk.attrib)
        try:
            quest_manifest.validate(changed, linked=True)
        except ValueError:
            pass
        else:
            raise AssertionError(f"Accepted broken linked declaration: {damage}")
    for path, attribute, replacement in [
        (meta + "uses-metavr-sdk", meta + "targetSdkVersion", "68"),
        ("queries/provider", android + "authorities", "org.khronos.openxr.runtime_broker"),
        ("application/service", android + "process", ":immersive"),
        ("application/activity", android + "exported", "false"),
        ("application/activity[2]", android + "exported", "true"),
        ("application/activity[2]", android + "screenOrientation", "portrait"),
        ("application/activity[2]/intent-filter/category", android + "name", "android.intent.category.LAUNCHER"),
    ]:
        damaged = ET.fromstring(first)
        damaged.find(path).set(attribute, replacement)
        try:
            quest_manifest.validate(damaged)
        except ValueError:
            pass
        else:
            raise AssertionError(f"Accepted broken headset declaration {path} {attribute}")
    print("Verified linked Horizon OS manifest, OpenXR runtime discovery and rejected damaged entry points")
    assert set(names(root, "uses-feature")) == {"android.hardware.camera", "android.hardware.vr.headtracking",
                                               "com.oculus.feature.PASSTHROUGH"}
    assert all(feature.attrib[android + "required"] == "false" for feature in root.findall("uses-feature"))
    assert root.find(meta + "uses-metavr-sdk") is not None
    assert sorted(names(root, "uses-permission")) == [
        "android.permission.ACCESS_NETWORK_STATE", "android.permission.INTERNET",
        "org.khronos.openxr.permission.OPENXR",
        "org.khronos.openxr.permission.OPENXR_SYSTEM"]
    # Verify non-name permission attributes from a loader manifest are preserved verbatim.
    loader_with_attr = Path(work) / "loader-attr.xml"
    loader_with_attr.write_text("""<manifest xmlns:android="http://schemas.android.com/apk/res/android">
      <uses-permission android:name="android.permission.BLUETOOTH" android:maxSdkVersion="30"/>
    </manifest>""", encoding="utf-8")
    subprocess.run([sys.executable, "tools/configure-quest-app.py", manifest, loader_with_attr], check=True)
    attr_root = ET.fromstring(manifest.read_bytes())
    bt = next(p for p in attr_root.findall("uses-permission") if p.get(android + "name") == "android.permission.BLUETOOTH")
    assert bt.get(android + "maxSdkVersion") == "30"
    assert sorted(names(root, "queries/intent/action")) == [
        "android.intent.action.VIEW", "org.khronos.openxr.OpenXRApiLayerService", "org.khronos.openxr.OpenXRRuntimeService"]
    assert [p.attrib[android + "authorities"] for p in root.findall("queries/provider")] == [
        "org.khronos.openxr.runtime_broker;org.khronos.openxr.system_runtime_broker"]
    panel, immersive = root.findall("application/activity")
    owner, = root.findall("application/service")
    assert owner.attrib == {android + "name": "dev.mediamanager.playback.QuestStreamService", android + "exported": "false"}
    assert panel.attrib == {android + "name": ".MainActivity", android + "exported": "true"}
    assert names(panel, "intent-filter/category") == [
        "android.intent.category.LAUNCHER", "android.intent.category.DEFAULT", "com.oculus.intent.category.2D"]
    assert immersive.attrib[android + "name"] == "dev.mediamanager.playback.QuestActivity"
    assert immersive.attrib[android + "process"] == ":immersive" and immersive.attrib[android + "exported"] == "false"
    # A configuration restart between offer and result would discard the single-use
    # lease. Exercise the same activity lifecycle as the headset build.
    fixture = ET.parse(Path(__file__).with_name("android-app") / "AndroidManifest.xml")
    activities = {a.attrib[android + "name"]: a for a in fixture.findall("application/activity")}
    for name in ("QuestActivity", "NetworkHandoffActivity$Receiver"):
        receiver = activities["dev.mediamanager.playback." + name]
        for attribute in ("process", "configChanges", "screenOrientation", "exported"):
            assert receiver.attrib[android + attribute] == immersive.attrib[android + attribute], attribute
    assert names(immersive, "intent-filter/action") == ["android.intent.action.MAIN"]
    assert names(immersive, "intent-filter/category") == [
        "android.intent.category.DEFAULT", "com.oculus.intent.category.VR", "org.khronos.openxr.intent.category.IMMERSIVE_HMD"]
