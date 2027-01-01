"""Verify that release provenance is tied to a single linked host and its actual bytes."""
import base64
import hashlib
import io
import json
import subprocess
import sys
import tarfile
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch

TOOLS = Path(__file__).resolve().parents[2] / "tools/release"
sys.path.insert(0, str(TOOLS))
from cargo_layout import asset_directories, release_fingerprints
from desktop import msys_git_licenses, upstream_licenses, verify_msys_source
from native import apple_linked_objects
from payload import tv_programs, viewport_assets, worker_programs
from registries import maven_licenses, maven_source_notices
from sources import Sources, fetch_revision, git


class ReleaseInputs(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_source_gateway_retry_keeps_the_exact_repository_and_revision(self):
        failure = subprocess.CalledProcessError(128, "git", stderr=b"The requested URL returned error: 504")
        url, commit = "https://example.com/fixture", "a" * 40
        with patch("sources.time.sleep") as sleep, patch("sources.git", side_effect=[failure, b""]) as fetch:
            fetch_revision(self.root, url, commit)
            sleep.assert_called_once_with(2)
            self.assertEqual(fetch.call_count, 2)
            self.assertEqual(fetch.call_args_list[0], fetch.call_args_list[1])
            self.assertEqual(fetch.call_args.args[-2:], (url, commit))
        with patch("sources.time.sleep") as sleep, patch("sources.git", side_effect=failure) as fetch:
            with self.assertRaises(subprocess.CalledProcessError):
                fetch_revision(self.root, url, commit)
            self.assertEqual(fetch.call_count, 3)
            self.assertEqual(sleep.call_count, 2)
        failure.stderr = b"The requested URL returned error: 404"
        with patch("sources.git", side_effect=failure) as fetch:
            with self.assertRaises(subprocess.CalledProcessError):
                fetch_revision(self.root, url, commit)
            self.assertEqual(fetch.call_count, 1)

    def test_web_and_native_caption_builds_share_only_the_pinned_git_archive(self):
        web = json.loads((TOOLS / "components.json").read_bytes())["web-ui"]
        native = json.loads((TOOLS.parents[1] / "apps/tauri/native-sources.json").read_bytes())
        self.assertFalse(web.keys() & native.keys())
        for field in ("repository", "commit"):
            self.assertEqual(web["zvbi-teletext"][field], native["zvbi"][field])
        tree = self.root / "tree"
        tree.mkdir()
        git(tree, "init", "--quiet")
        (tree / "Makefile").write_bytes(b"all:\n")
        (tree / "COPYING").write_bytes(b"Upstream license")
        git(tree, "add", ".")
        git(tree, "-c", "user.name=Fixture", "-c", "user.email=test@example.com", "commit", "-qm", "test: package codec")
        revision = git(tree, "rev-parse", "HEAD").decode().strip()
        cache = self.root / "cache"
        cache.mkdir()
        sources = Sources(self.root / "output", cache)
        url = "https://example.com/fixture"
        wasm = sources.add_git("zvbi-teletext", url, revision, repo=tree, recipes=["Makefile"], recurse=False)
        (tree / "Makefile").write_bytes(b"native:\n")
        player = sources.add_git("zvbi", url, revision, repo=tree, worktree=True)
        self.assertEqual(wasm["archive"], player["archive"])
        self.assertTrue(wasm["licenses"] and wasm["buildRecipes"] and player["patches"])
        self.assertNotIn("patches", wasm)
        self.assertNotIn("buildRecipes", player)
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            sources.add_git("zvbi", url, revision, repo=tree)

    def test_tv_catalog_binds_localized_and_ascii_manifests_to_their_own_bytecode(self):
        header = bytes.fromhex("c61fbc03c103191f01000000")
        packages, images, literals, rows = {}, {}, {}, []
        bundle = header
        for plugin, name, encoding in [("local", "Local provider", "ascii"), ("translated", "標準映像", "utf-16le")]:
            manifest = {"id": plugin, "name": name, "entry": "main.mjs"}
            packages[plugin] = (self.root, manifest)
            images[plugin] = header + plugin.encode()
            serialized = json.dumps(manifest, separators=(",", ":"), ensure_ascii=False)
            literals[plugin] = serialized.encode(encoding)
            sha = hashlib.sha256(images[plugin]).hexdigest()
            rows.append('{ manifest: JSON.parse(' + json.dumps(serialized, ensure_ascii=False)
                        + '), bytecode: () => require("./danmaku/' + sha + '.bundle.js") }')
            bundle += literals[plugin] + base64.b64encode(images[plugin])
        metro = ",\n".join(rows)
        verified = tv_programs(bundle, metro, packages, images)
        self.assertEqual(verified["translated"]["manifestLiteral"]["encoding"], "utf-16le")
        self.assertEqual(verified["local"]["manifestLiteral"]["encoding"], "ascii")
        with self.assertRaisesRegex(ValueError, "Missing packaged"):
            tv_programs(bundle.replace(literals["translated"], b"translated"), metro, packages, images)
        with self.assertRaisesRegex(ValueError, "Invalid isolated"):
            tv_programs(bundle, metro.replace(sha, "0" * 64), packages, images)
        with self.assertRaisesRegex(ValueError, "Missing isolated"):
            tv_programs(bundle.replace(base64.b64encode(images["local"]), b""), metro, packages, images)
        with self.assertRaisesRegex(ValueError, "inventory"):
            tv_programs(bundle, rows[0], packages, images)

    def test_worker_programs_match_the_built_bytes_and_manifest_set(self):
        data = b"export function connectSource() {}"
        sha = hashlib.sha256(data).hexdigest()
        name = f"assets/provider-{sha}.js"
        script = self.root / name
        script.parent.mkdir()
        script.write_bytes(data)
        (script.parent / "provider-worker-abc.js").write_bytes(b"worker")
        programs = {"independent": (name, sha)}
        expected = set(programs)
        self.assertEqual(worker_programs(self.root, programs, expected)["independent"],
                         {"file": name, "bytes": len(data), "sha256": sha})
        with self.assertRaisesRegex(ValueError, "inventory"):
            worker_programs(self.root, programs, expected | {"missing"})
        with self.assertRaisesRegex(ValueError, "Invalid"):
            worker_programs(self.root, {"independent": ("../" + name, sha)}, expected)
        script.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "changed"):
            worker_programs(self.root, programs, expected)
        script.write_bytes(data)
        (script.parent / ("provider-" + hashlib.sha256(b"old").hexdigest() + ".js")).write_bytes(b"old")
        with self.assertRaisesRegex(ValueError, "Unregistered"):
            worker_programs(self.root, programs, expected)

    def test_viewport_assets_are_pinned_to_their_package_and_shipped_once(self):
        plugin = self.root.resolve() / "site"
        plugin.mkdir()
        data = b"video {width: 100%}"
        (plugin / "style.css").write_bytes(b"\xef\xbb\xbf" + data)
        rule = {"cssAssets": ["style.css"]}
        packages = {"site": (plugin, {"assets": ["style.css"], "webMatches": [rule, rule]})}
        sha = hashlib.sha256(data).hexdigest()
        name = f"assets/page-{sha}.txt"
        asset = self.root / name
        asset.parent.mkdir()
        asset.write_bytes(data)
        self.assertEqual(viewport_assets(self.root, packages)["site"],
                         [{"source": "site/style.css", "webFile": name, "bytes": len(data), "sha256": sha}])
        asset.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "changed"):
            viewport_assets(self.root, packages)
        asset.write_bytes(data)
        (asset.parent / "page-stale.txt").write_bytes(b"old")
        with self.assertRaisesRegex(ValueError, "Unregistered"):
            viewport_assets(self.root, packages)
        rule["cssAssets"] = ["other.css"]
        with self.assertRaisesRegex(ValueError, "Invalid"):
            viewport_assets(self.root, packages)

    def test_page_module_receipts_bind_the_source_and_the_compiled_asset(self):
        plugin = self.root.resolve() / "site"
        plugin.mkdir()
        source = b"import { start } from '../shared.mjs'; start();"
        bundle = b"(function(){ document.body.title = 'Playing'; })();"
        script = plugin / "view.mjs"
        script.write_bytes(source)
        before, after = hashlib.sha256(source).hexdigest(), hashlib.sha256(bundle).hexdigest()
        asset = self.root / f"assets/page-{after}.txt"
        asset.parent.mkdir()
        asset.write_bytes(bundle)
        packages = {"site": (plugin, {"assets": ["view.mjs"], "webMatches": [{"jsAssets": ["view.mjs"]}]})}
        compiled = {("site", "view.mjs"): {"input": before, "output": after}}
        info = viewport_assets(self.root, packages, compiled)["site"][0]
        self.assertEqual((info["bytes"], info["inputSha256"], info["sha256"]), (len(bundle), before, after))
        script.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "Invalid"):
            viewport_assets(self.root, packages, compiled)
        script.write_bytes(source)
        asset.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "changed"):
            viewport_assets(self.root, packages, compiled)

    def test_msys_upstream_license_excludes_vendored_texts_and_nonlicenses(self):
        compressed = io.BytesIO()
        with tarfile.open(fileobj=compressed, mode="w:gz") as archive:
            for name in ("package/COPYING", "package/third-party/LICENSE", "package/NOTICE", "../COPYING", "package/AUTHORS"):
                item = tarfile.TarInfo(name)
                item.size = len(name)
                archive.addfile(item, io.BytesIO(name.encode()))
            link = tarfile.TarInfo("package/LICENSE")
            link.type = tarfile.SYMTYPE
            link.linkname = "third-party/LICENSE"
            archive.addfile(link)
        compressed.seek(0)
        sources = Sources(self.root / "output", self.root / "cache")
        ref, = upstream_licenses(sources, "msys/source.tar.gz", compressed)
        self.assertEqual((sources.output / ref).read_bytes(), b"package/COPYING")
        self.assertEqual(next(iter(sources.texts.values()))["attributions"], ["msys/source.tar.gz/package/COPYING"])

    def test_msys_split_package_uses_only_the_pinned_git_tree(self):
        project = self.root / "source"
        project.mkdir()
        git(project, "init", "--quiet")
        (project / "vendor").mkdir()
        (project / "vendor/LICENSE").write_bytes(b"Unrelated dependency")
        for body in (b"Pinned text", b"Newer text"):
            (project / "COPYING").write_bytes(body)
            git(project, "add", ".")
            git(project, "-c", "user.name=Fixture", "-c", "user.email=test@example.com",
                "commit", "-qm", "test: change license")
        commit = git(project, "rev-parse", "HEAD^").decode().strip()
        git(project, "repack", "-ad")
        archive = self.root / "package.tar"
        info = (f"  source = codec::git+https://example.com/codec.git#commit={commit}\n"
                "pkgname = mingw-w64-ucrt-x86_64-libcodec\npkgname = mingw-w64-ucrt-x86_64-codec\n").encode()
        with tarfile.open(archive, "w") as tar:
            item = tarfile.TarInfo("mingw-w64-codec/.SRCINFO")
            item.size = len(info)
            tar.addfile(item, io.BytesIO(info))
            tar.add(project / ".git", arcname="mingw-w64-codec/codec")
        sources = Sources(self.root / "output", self.root / "cache")
        name = "mingw-w64-ucrt-x86_64-libcodec"
        with tarfile.open(archive) as tar:
            self.assertEqual(msys_git_licenses(sources, tar, "unrelated"), [])
            ref, = msys_git_licenses(sources, tar, name)
        self.assertEqual((sources.output / ref).read_bytes(), b"Pinned text")
        self.assertEqual(next(iter(sources.texts.values()))["attributions"], [f"{name}/codec@{commit}/COPYING"])

    def test_link_evidence_is_limited_to_the_apple_object_table(self):
        path = self.root / "host.linkmap"
        objects = [b"[  1] /build path/libavcodec.a(video.o)", b"[  2] /build/libmpv.a[4](audio.o)"]
        symbols = b"# Symbols:\n[  3] /build/libass.a(fake.o)\n\xff\x80\n"
        for table in (b"", b"# Object files:\n", b"# Object files:\nmalformed\n"):
            path.write_bytes(table + symbols)
            with self.assertRaisesRegex(ValueError, "Missing linker object table"):
                apple_linked_objects(path)
        path.write_bytes(b"# Arch: arm64\n# Object files:\n" + b"\n".join(objects) + b"\n# Sections:\n" + symbols)
        self.assertEqual(apple_linked_objects(path), objects)

    def test_android_bsd_notices_are_bound_to_the_actual_package_and_revision(self):
        coord = "com.parse.bolts:bolts-tasks:1.4.0"
        pins = json.loads((TOOLS / "components.json").read_bytes())["maven-sources"]
        pin = next(pin for pin in pins if coord in pin["artifacts"])
        pom = ET.fromstring(
            '<project xmlns="http://maven.apache.org/POM/4.0.0"><groupId>com.parse.bolts</groupId>'
            '<artifactId>bolts-tasks</artifactId><version>1.4.0</version>'
            '<scm><url>https://github.com/BoltsFramework/Bolts-Android</url></scm>'
            '<licenses><license><name>BSD License</name>'
            '<url>https://github.com/BoltsFramework/Bolts-Android/blob/master/LICENSE</url>'
            '</license></licenses></project>')
        sources = Sources(self.root / "output", self.root / "cache")
        sources.components[pin["name"]] = dict(pin)
        row = {"artifacts": [{"name": "bolts-tasks-1.4.0.jar", "sha256": pin["artifacts"][coord]}]}
        with patch.object(sources, "checkout", return_value=self.root) as checkout, \
                patch("registries.git", side_effect=[b"License text", b"Patent text"]) as read:
            for path in ("{*}version", "{*}scm/{*}url", "{*}licenses/{*}license/{*}url"):
                node = pom.find(path)
                previous, node.text = node.text, "unrelated"
                with self.assertRaisesRegex(ValueError, "Mismatched"):
                    maven_source_notices(sources, coord, row, pom, pin)
                node.text = previous
            checkout.assert_not_called()
            refs = maven_source_notices(sources, coord, row, pom, pin)
            checkout.assert_called_once_with(pin["repository"], pin["commit"])
            self.assertEqual([call.args[-1] for call in read.call_args_list],
                             [pin["commit"] + ":" + path for path in ("LICENSE", "PATENTS")])
            self.assertEqual([(sources.output / ref).read_bytes() for ref in refs],
                             [b"License text", b"Patent text"])
            self.assertEqual(row["sourceComponent"], "bolts-tasks")
            read.side_effect = [b""]
            with self.assertRaisesRegex(ValueError, "Invalid upstream notice"):
                maven_source_notices(sources, coord, row, pom, pin)

    def test_android_layout_and_solver_require_their_own_binary_and_share_the_release_source(self):
        pins = json.loads((TOOLS / "components.json").read_bytes())["maven-sources"]
        pin = next(pin for pin in pins if pin["name"] == "androidx-constraintlayout")
        sources = Sources(self.root / "output", self.root / "cache")

        def add_source(name, repository, commit, **kwargs):
            sources.components[name] = {"repository": repository, "commit": commit}

        with patch.object(sources, "checkout", return_value=self.root), \
                patch.object(sources, "add_git", side_effect=add_source) as add:
            for module, ext, other in [("constraintlayout", "aar", "constraintlayout-solver"),
                                       ("constraintlayout-solver", "jar", "constraintlayout")]:
                coord = f"androidx.constraintlayout:{module}:2.0.1"
                pom = ET.fromstring(
                    f"<project><groupId>androidx.constraintlayout</groupId><artifactId>{module}</artifactId>"
                    "<version>2.0.1</version><scm><url>https://android.googlesource.com/platform/tools/sherpa</url></scm>"
                    "<licenses><license><url>http://www.apache.org/licenses/LICENSE-2.0.txt</url></license></licenses></project>")
                other_coord = f"androidx.constraintlayout:{other}:2.0.1"
                binary = {"name": f"{module}-2.0.1.{ext}", "sha256": pin["artifacts"][other_coord]}
                row = {"artifacts": [binary]}
                with self.assertRaisesRegex(ValueError, "Mismatched"):
                    maven_source_notices(sources, coord, row, pom, pin)
                self.assertNotIn("sourceComponent", row)
                binary["sha256"] = pin["artifacts"][coord]
                declared = maven_licenses(sources, self.root, coord, row, pom, {"Apache-2.0": b"Apache license"})
                maven_source_notices(sources, coord, row, pom, pin, declared)
                self.assertEqual(row["sourceComponent"], pin["name"])
                self.assertEqual(sources.components[pin["name"]]["licenses"], declared)
            add.assert_called_once_with(pin["name"], pin["repository"], pin["commit"],
                                        repo=self.root, recurse=False, recipes=pin["recipes"])

    def test_android_inherited_license_uses_only_the_resolved_parent(self):
        project = '<project xmlns="http://maven.apache.org/POM/4.0.0">'
        ids = '<groupId>fixture</groupId><artifactId>base</artifactId><version>26.0-android</version>'
        child = ET.fromstring(project + '<parent>' + ids + '</parent></project>')
        directory = self.root / "caches/modules-2/files-2.1/fixture/base/26.0-android"
        path = directory / "hash1/base-26.0-android.pom"
        path.parent.mkdir(parents=True)
        parent = (project + ids + '<licenses><license><name>The Apache Software License, Version 2.0</name>'
                  '</license></licenses></project>').encode()
        sources = Sources(self.root / "output", self.root / "cache")
        texts = {"Apache-2.0": b"Apache test text", "MIT": b"MIT test text"}

        def resolve(row, pom=child):
            return maven_licenses(sources, self.root, "fixture:module:1.0", row, pom, texts)

        self.assertEqual(resolve({}), [])
        path.write_bytes(parent)
        row = {}
        self.assertEqual(len(resolve(row)), 1)
        proof, = row["licenseParents"]
        self.assertEqual(proof["component"], "fixture:base:26.0-android")
        self.assertEqual((sources.output / proof["file"]).read_bytes(), parent)
        self.assertEqual(proof["sha256"], hashlib.sha256(parent).hexdigest())
        path.write_text(project + ids.replace('base', 'other') + '</project>')
        with self.assertRaisesRegex(ValueError, "Mismatched"):
            resolve({})
        path.write_text(project + ids + '<parent>' + ids + '</parent></project>')
        with self.assertRaisesRegex(ValueError, "Cyclic"):
            resolve({})
        second = directory / "hash2" / path.name
        second.parent.mkdir()
        second.write_bytes(parent)
        with self.assertRaisesRegex(ValueError, "Ambiguous"):
            resolve({})
        ET.SubElement(ET.SubElement(ET.SubElement(child, 'licenses'), 'license'), 'name').text = 'MIT'
        row = {}
        self.assertEqual(len(resolve(row)), 1)
        self.assertNotIn("licenseParents", row)

    def test_release_build_units(self):
        cargo = {"target_directory": self.root / "target", "build_directory": self.root / "build cache"}
        crate = "mediamanager-mobile"
        for root, unit, fingerprint in (
            (cargo["target_directory"], f"build/{crate}-111", f".fingerprint/{crate}-111"),
            (cargo["build_directory"], f"build/{crate}/222", f"build/{crate}/222/fingerprint"),
        ):
            release = root / "aarch64-apple-ios/release"
            for other in (release / unit, root / "debug" / unit, release / "build/mediamanager-desktop/333"):
                (other / "out/tauri-codegen-assets").mkdir(parents=True)
            path = release / fingerprint / "lib-mediamanager_mobile.json"
            path.parent.mkdir(parents=True)
            path.write_text("{}")
            self.assertEqual(list(release_fingerprints(root)), [path])
        dirs = list(asset_directories(cargo, crate))
        self.assertEqual(len(dirs), 2)
        self.assertTrue(all("release" in p.parts and crate in str(p) for p in dirs))

    def test_embedded_assets(self):
        ui, first, second = [self.root / p for p in ("dist", "build 1", "build 2")]
        for folder in (ui, first, second):
            folder.mkdir()
        body = b"const linked = true;"
        encoded = subprocess.check_output(["node", "-e", "process.stdout.write(require('node:zlib')."
                                           "brotliCompressSync(require('node:fs').readFileSync(0)))"], input=body)
        (ui / "app.js").write_bytes(body)
        (ui / "LICENSE").write_bytes(b"License text")
        (first / "hash.js").write_bytes(encoded)
        (second / "hash").write_bytes(b"License text")
        host = b"/app.js\0/LICENSE\0License text" + encoded
        cmd = ["node", TOOLS / "embedded-ui.mjs", ui, first, second]
        # Never combine unrelated partial builds to make one inventory.
        self.assertNotEqual(subprocess.run(cmd, input=host, capture_output=True).returncode, 0)
        (second / "hash.js").write_bytes(encoded)
        result = json.loads(subprocess.check_output(cmd, input=host))
        self.assertEqual(result["app.js"]["encoding"], "br")
        self.assertEqual(result["app.js"]["offset"], host.index(encoded))
        self.assertEqual(result["app.js"]["decodedSha256"], hashlib.sha256(body).hexdigest())
        self.assertEqual(result["LICENSE"]["encoding"], "identity")
        for corrupt in (host[:-1], host.replace(b"/app.js", b"/old.js")):
            self.assertNotEqual(subprocess.run(cmd, input=corrupt, capture_output=True).returncode, 0)

    def test_signature_requires_a_trusted_key(self):
        source = self.root / "archive.src.tar.zst"
        valid = "[GNUPG:] VALIDSIG 123\n[GNUPG:] TRUST_FULLY 0 pgp"
        with patch("desktop.run", return_value=valid):
            verify_msys_source(self.root, source)
        for status in ("", valid.replace("FULLY", "UNDEFINED"), valid + "\n[GNUPG:] REVKEYSIG 123"):
            with patch("desktop.run", return_value=status), self.assertRaises(ValueError):
                verify_msys_source(self.root, source)


if __name__ == "__main__":
    unittest.main()
