const { getDefaultConfig } = require("expo/metro-config");
const { withUniwindConfig } = require("uniwind/metro");
const { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const assets = path.join(__dirname, ".expo", "library-assets.js");
const packages = path.resolve(__dirname, "../../packages");
const plugins = path.join(packages, "plugins");

function statements(sql) {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(sql);
    const result = [];
    for (let remaining = sql.trim(); remaining; ) {
      const { sourceSQL } = database.prepare(remaining);
      if (!sourceSQL || !remaining.startsWith(sourceSQL)) throw new Error("Cannot compile the shared library schema");
      result.push(sourceSQL);
      remaining = remaining.slice(sourceSQL.length).trim();
    }
    return result;
  } finally { database.close(); }
}

function relativeToAssets(file) {
  return JSON.stringify(path.relative(path.dirname(assets), file).split(path.sep).join("/"));
}

const modules = [];
const commentEntries = [], commentModules = [], maskModules = [];
for (const directory of readdirSync(plugins, { withFileTypes: true }).filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
  const root = path.join(plugins, directory.name);
  const manifestPath = path.join(root, "manifest.json");
  if (!existsSync(manifestPath)) continue;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!["source", "danmaku", "video-mask"].includes(manifest.slot)) continue;
  const entry = typeof manifest.entry === "string" && path.resolve(root, manifest.entry);
  if (!entry || !entry.startsWith(root + path.sep) || !existsSync(entry)) throw new Error(`Missing source plugin entry in ${directory.name}`);
  if (manifest.slot === "danmaku" || manifest.slot === "video-mask") {
    const index = commentEntries.push(manifestPath) - 1;
    const entries = manifest.slot === "video-mask" ? maskModules : commentModules;
    entries.push(`{ manifest: require(${relativeToAssets(manifestPath)}), bytecode: () => require("./danmaku/${index}.bundle.js") }`);
    continue;
  }
  modules.push(`{ manifest: require(${relativeToAssets(manifestPath)}), loadModule: () => import(${relativeToAssets(entry)}) }`);
}
const schema = statements(readFileSync(path.join(packages, "sqlite-engine/schema/schema.sql"), "utf8"));
require("node:child_process").execFileSync(process.execPath, [path.join(__dirname, "plugins/build-danmaku.mjs"), ...commentEntries]);
const bundle = `exports.sources = [${modules.join(",\n")}];\nexports.danmaku = [${commentModules.join(",\n")}];\nexports.masks = [${maskModules.join(",\n")}];\nexports.schema = ${JSON.stringify(schema)};\n`;
mkdirSync(path.dirname(assets), { recursive: true });
if (!existsSync(assets) || readFileSync(assets, "utf8") !== bundle) writeFileSync(assets, bundle);

const config = getDefaultConfig(__dirname);
const readerZip = require("./reader/zip-hermes.cjs")(path.dirname(assets));
if (!config.resolver.sourceExts.includes("mjs")) config.resolver.sourceExts.push("mjs");
const resolveRequest = config.resolver.resolveRequest ?? ((context, name, platform) => context.resolveRequest(context, name, platform));
config.resolver.resolveRequest = (context, name, platform) => {
  if (name === "@mediamanager/tv-library-bundle") return { type: "sourceFile", filePath: assets };
  // The shared range reader uses browser codecs on the web. Hermes needs zip.js's JS inflater.
  if (name === "@zip.js/zip.js/external" || name === "@zip.js/zip.js") return { type: "sourceFile", filePath: readerZip };
  return resolveRequest(context, name, platform);
};

module.exports = withUniwindConfig(config, {
  cssEntryFile: "./global.css",
});
