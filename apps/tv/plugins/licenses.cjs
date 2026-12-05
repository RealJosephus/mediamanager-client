const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { IOSConfig, withDangerousMod, withXcodeProject } = require("expo/config-plugins");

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
    const files = fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^(licen[cs]e|copying|notice|patents)(?:[.-].*)?$/i.test(entry.name))
      .map(entry => entry.name).sort();
    found.set(key, [key, typeof pkg.license === "string" ? pkg.license : "",
      ...files.map(file => fs.readFileSync(path.join(dir, file), "utf8"))].filter(Boolean).join("\n"));
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) visit(manifest, dep);
  }
  const manifest = path.join(root, "package.json");
  for (const name of Object.keys(JSON.parse(fs.readFileSync(manifest, "utf8")).dependencies)) visit(manifest, name);
  return [fs.readFileSync(path.resolve(root, "../../LICENSE"), "utf8"),
    ...Array.from(found.keys()).sort().map(key => found.get(key))].join("\n\n");
}

const filename = "MediaManager-Licenses.txt";
module.exports = config => {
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
