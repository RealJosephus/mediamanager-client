const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { AndroidConfig, IOSConfig, withAndroidManifest, withDangerousMod, withXcodeProject } = require("expo/config-plugins");

const LICENSE_FILE_PATTERN = /^(licen[cs]e|copying|notice|patents)(?:[.-].*)?$/i;
const SKIP_DIRS = new Set(["node_modules", ".git", "test", "tests", "__tests__", "example", "examples"]);

function collectLicenseFiles(rootDir, maxDepth = 2) {
  const results = [];
  function walk(currentDir, depth) {
    let entries;
    try { entries = fs.readdirSync(currentDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isFile() && LICENSE_FILE_PATTERN.test(entry.name)) {
        results.push(fullPath);
      } else if (entry.isDirectory() && depth < maxDepth && !SKIP_DIRS.has(entry.name)) {
        walk(fullPath, depth + 1);
      }
    }
  }
  walk(rootDir, 0);
  return results.sort();
}

function describeLicenseField(pkg) {
  if (typeof pkg.license === "string" && pkg.license.trim()) return pkg.license.trim();
  if (pkg.license && typeof pkg.license === "object" && typeof pkg.license.type === "string") return pkg.license.type.trim();
  if (Array.isArray(pkg.licenses)) {
    const types = pkg.licenses.map(item => (typeof item === "string" ? item : item?.type)).filter(Boolean);
    if (types.length > 0) return types.join(" OR ");
  }
  return "";
}

function notices(root) {
  const found = new Map();
  function visit(parent, name) {
    const directories = createRequire(parent).resolve.paths("@mediamanager/package-lookup");
    const candidate = directories.map(dir => path.join(dir, name, "package.json")).find(file => fs.existsSync(file));
    if (!candidate) return;
    const manifest = fs.realpathSync(candidate);
    const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
    const key = pkg.name + " " + pkg.version;
    if (found.has(key)) return;
    const dir = path.dirname(manifest);
    const seenBodies = new Set();
    const bodies = [];
    for (const filePath of collectLicenseFiles(dir)) {
      const body = fs.readFileSync(filePath, "utf8").trim();
      if (body && !seenBodies.has(body)) {
        seenBodies.add(body);
        bodies.push(body);
      }
    }
    const spdx = describeLicenseField(pkg);
    const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url ?? "";
    const attribution = bodies.length === 0 ? [spdx, pkg.homepage || repo].filter(Boolean).join(" — ") : spdx;
    found.set(key, [key, attribution, ...bodies].filter(Boolean).join("\n"));
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) visit(manifest, dep);
  }
  const manifest = path.join(root, "package.json");
  const plugins = path.resolve(root, "../../packages/plugins");
  for (const entry of fs.readdirSync(plugins, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(plugins, entry.name);
    const file = path.join(directory, "manifest.json");
    if (!fs.existsSync(file)) continue;
    const plugin = JSON.parse(fs.readFileSync(file, "utf8"));
    if (plugin.slot === "video-shader") {
      const key = plugin.name + " " + plugin.version;
      found.set(key, [key, ...collectLicenseFiles(directory).map(p => fs.readFileSync(p, "utf8"))].join("\n"));
    }
  }
  for (const name of Object.keys(JSON.parse(fs.readFileSync(manifest, "utf8")).dependencies)) visit(manifest, name);
  return [fs.readFileSync(path.resolve(root, "../../LICENSE"), "utf8"),
    ...Array.from(found.keys()).sort().map(key => found.get(key))].join("\n\n");
}

const filename = "MediaManager-Licenses.txt";
module.exports = config => {
  config = withAndroidManifest(config, mod => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    application.$["android:usesCleartextTraffic"] = "true";
    return mod;
  });
  config = withDangerousMod(config, ["android", async mod => {
    const dir = path.join(mod.modRequest.platformProjectRoot, "app/src/main/assets");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, filename), notices(mod.modRequest.projectRoot));
    return mod;
  }]);
  return withXcodeProject(config, mod => {
    const name = mod.modRequest.projectName;
    fs.writeFileSync(path.join(mod.modRequest.platformProjectRoot, filename), notices(mod.modRequest.projectRoot));
    if (!mod.modResults.hasFile(filename)) IOSConfig.XcodeUtils.addResourceFileToGroup({
      filepath: filename, groupName: name, project: mod.modResults, isBuildFile: true,
    });
    return mod;
  });
};
