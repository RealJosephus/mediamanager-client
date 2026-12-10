"""Initialize provenance before builds or generators change a clean Actions checkout."""
import os
import platform
import shutil
import subprocess
from pathlib import Path

from sources import ROOT, git, write_json

temp = Path(os.environ["RUNNER_TEMP"]).resolve() / "client-release"
temp.mkdir()
evidence = temp / "build"
evidence.mkdir()
revision = git(ROOT, "rev-parse", "HEAD").decode().strip()
if git(ROOT, "status", "--porcelain") or revision != os.environ["GITHUB_SHA"]:
    raise SystemExit("Release builds require the clean selected commit")
info = {"commit": revision, "tree": git(ROOT, "rev-parse", "HEAD^{tree}").decode().strip(),
        "workflow": os.environ["GITHUB_WORKFLOW_REF"], "runId": os.environ["GITHUB_RUN_ID"],
        "runAttempt": os.environ["GITHUB_RUN_ATTEMPT"], "runnerImage": os.environ.get("ImageVersion"),
        "platform": platform.platform(), "architecture": platform.machine(), "tools": {}}
for tool in ("git", "node", "pnpm", "rustc", "cargo", "python", "xcodebuild"):
    program = shutil.which(tool)
    if program:
        flag = "-version" if tool == "xcodebuild" else "-Vv" if tool == "rustc" else "--version"
        info["tools"][tool] = subprocess.check_output([program, flag], text=True).strip()
write_json(evidence / "checkout.json", info)
gradle = temp / "gradle"
(gradle / "init.d").mkdir(parents=True)
shutil.copyfile(ROOT / "tools/release/android-dependencies.gradle", gradle / "init.d/release.gradle")
(gradle / "gradle.properties").write_text("org.gradle.configuration-cache=false\n", encoding="utf-8")
env = {"MM_RELEASE_ROOT": temp, "MM_RELEASE_EVIDENCE": evidence, "MM_RELEASE_MODULES": evidence / "vite",
       "GRADLE_USER_HOME": gradle, "npm_config_store_dir": temp / "pnpm-store",
       "npm_config_cache": temp / "npm-cache", "BASH_ENV": ROOT / "tools/release/trace.sh",
       "PYTHONDONTWRITEBYTECODE": "1", "SOURCE_DATE_EPOCH": git(ROOT, "show", "-s", "--format=%ct", revision).decode().strip()}
with Path(os.environ["GITHUB_ENV"]).open("a", encoding="utf-8") as file:
    for key, value in env.items():
        print(key + "=" + (value.as_posix() if isinstance(value, Path) else value), file=file)
