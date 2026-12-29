const { getDefaultConfig } = require("expo/metro-config");
const { withUniwindConfig } = require("uniwind/metro");
const { mkdirSync, readFileSync, writeFileSync, existsSync } = require("node:fs");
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

const catalogs = { source: [], "video-shader": [], "playback-filter": [], danmaku: [], "video-mask": [] };
const programs = JSON.parse(require("node:child_process").execFileSync(process.execPath,
  [path.join(__dirname, "plugins/build-danmaku.mjs"), "--inventory", plugins], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
for (const manifest of programs) {
  // Keep the validated metadata and the image from the very same build. A
  // separate require of a changed manifest could grant an older image new capabilities.
  const { id, slot } = manifest;
  const image = JSON.stringify("./danmaku/" + id + ".bundle.js");
  const metadata = JSON.stringify(JSON.stringify(manifest));
  catalogs[slot].push(`{ manifest: JSON.parse(${metadata}), bytecode: () => require(${image}) }`);
}
const schema = statements(readFileSync(path.join(packages, "sqlite-engine/schema/schema.sql"), "utf8"));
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
