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

const catalogs = { source: [], "video-shader": [], "playback-filter": [], danmaku: [], "video-mask": [] };
const programs = [];
for (const directory of readdirSync(plugins, { withFileTypes: true }).filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
  const root = path.join(plugins, directory.name);
  const manifestPath = path.join(root, "manifest.json");
  if (!existsSync(manifestPath)) continue;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!Object.hasOwn(catalogs, manifest.slot)) continue;
  const entry = typeof manifest.entry === "string" && path.resolve(root, manifest.entry);
  if (!entry || !entry.startsWith(root + path.sep) || !existsSync(entry)) throw new Error(`Missing TV plugin entry in ${directory.name}`);
  programs.push(manifestPath);
  const image = JSON.stringify("./danmaku/" + directory.name + ".bundle.js");
  catalogs[manifest.slot].push(`{ manifest: require(${relativeToAssets(manifestPath)}), bytecode: () => require(${image}) }`);
}
const schema = statements(readFileSync(path.join(packages, "sqlite-engine/schema/schema.sql"), "utf8"));
require("node:child_process").execFileSync(process.execPath, [path.join(__dirname, "plugins/build-danmaku.mjs"), ...programs]);
const bundle = Object.entries({ sources: catalogs.source, shaders: catalogs["video-shader"], playbackFilters: catalogs["playback-filter"],
  masks: catalogs["video-mask"], danmaku: catalogs.danmaku }).map(([name, list]) => `exports.${name} = [${list.join(",\n")}];\n`).join("")
  + `exports.schema = ${JSON.stringify(schema)};\n`;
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
  const resolved = resolveRequest(context, name, platform);
  if (resolved.type === "sourceFile" && resolved.filePath.startsWith(plugins + path.sep) && /\.[cm]?[jt]sx?$/i.test(resolved.filePath)) {
    throw new Error("TV plugin code must be compiled into a private Hermes image: " + name);
  }
  return resolved;
};

module.exports = withUniwindConfig(config, {
  cssEntryFile: "./global.css",
});
