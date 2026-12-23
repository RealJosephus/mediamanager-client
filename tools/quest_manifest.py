"""Validate Android and Horizon OS entry points after manifest merging and resource linking."""
from pathlib import Path
import os
import subprocess
import xml.etree.ElementTree as ET


android = "{http://schemas.android.com/apk/res/android}"
meta = "{http://schemas.meta.com/metavr-sdk}"
analyzer = Path(os.environ["ANDROID_HOME"]) / "cmdline-tools/latest/bin/apkanalyzer"


def read_apk(apk, evidence=None):
    manifest = subprocess.check_output([analyzer, "manifest", "print", apk])
    if evidence:
        Path(evidence).write_bytes(manifest)
    validate(ET.fromstring(manifest), linked=True)


def validate(root, *, linked=False):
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
    if panel.get(android + "exported") != "true":
        raise ValueError("The Android launcher cannot open the panel")
    if owner.get(android + "process", default_process) != panel_process:
        raise ValueError("The bound stream service must live in the library process")
    if immersive.get(android + "process") != ":immersive" or panel_process in (":immersive", package + ":immersive"):
        raise ValueError("The immersive activity must have its own private process")
    if owner.get(android + "exported") != "false" or immersive.get(android + "exported") != "false":
        raise ValueError("The decoder and library binding must both be private")
    if owner.findall("intent-filter") or owner.get(android + "isolatedProcess") == "true":
        raise ValueError("The stream lease must use an explicit connection to its owner")
    check_entry(panel, {"android.intent.category.DEFAULT", "android.intent.category.LAUNCHER", "com.oculus.intent.category.2D"})
    check_entry(immersive, {"android.intent.category.DEFAULT", "com.oculus.intent.category.VR", "org.khronos.openxr.intent.category.IMMERSIVE_HMD"})
    # apkanalyzer prints ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE as 0.
    orientation = immersive.get(android + "screenOrientation")
    if orientation != "landscape" and not (linked and orientation == "0"):
        raise ValueError("Missing landscape orientation on the immersive activity")
    if any(node.get(android + "name") in {"android.intent.category.LAUNCHER", "com.oculus.intent.category.2D"}
           for node in immersive.findall("intent-filter/category")):
        raise ValueError("An immersive handoff cannot be a panel launch target")
    permissions = {node.get(android + "name") for node in root.findall("uses-permission")
                   if android + "maxSdkVersion" not in node}
    for required in ("android.permission.INTERNET", "org.khronos.openxr.permission.OPENXR",
                     "org.khronos.openxr.permission.OPENXR_SYSTEM"):
        if required not in permissions:
            raise ValueError(f"Missing headset permission {required}")
    features = {node.get(android + "name"): node.get(android + "required") for node in root.findall("uses-feature")}
    for optional in ("android.hardware.vr.headtracking", "com.oculus.feature.PASSTHROUGH"):
        if features.get(optional) != "false":
            raise ValueError(f"Expected optional Android feature {optional}")
    head = next(node for node in root.findall("uses-feature") if node.get(android + "name") == "android.hardware.vr.headtracking")
    if int(head.get(android + "version", "0"), 0) != 1:
        raise ValueError("Missing head tracking feature version")
    services = {node.get(android + "name") for node in root.findall("queries/intent/action")}
    for interface in ("OpenXRRuntimeService", "OpenXRApiLayerService"):
        if "org.khronos.openxr." + interface not in services:
            raise ValueError(f"OpenXR service discovery missing {interface}")
    brokers = {authority for provider in root.findall("queries/provider")
               for authority in provider.get(android + "authorities", "").split(";")}
    for broker in ("runtime_broker", "system_runtime_broker"):
        if "org.khronos.openxr." + broker not in brokers:
            raise ValueError(f"OpenXR provider discovery missing {broker}")
    # In the linked manifest the element can lose its prefix, but both
    # attributes must still belong to the Horizon SDK namespace.
    sdk = root.findall(meta + "uses-metavr-sdk") + root.findall("uses-metavr-sdk")
    if (len(sdk) != 1 or (not linked and sdk[0].tag != meta + "uses-metavr-sdk")
            or int(sdk[0].get(meta + "minSdkVersion", "0"), 0) != 69
            or int(sdk[0].get(meta + "targetSdkVersion", "0"), 0) < 69):
        raise ValueError("Missing Horizon OS hybrid activity SDK levels")
