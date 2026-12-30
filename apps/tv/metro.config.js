const { getDefaultConfig } = require("expo/metro-config");
const { withUniwindConfig } = require("uniwind/metro");
const { readFileSync } = require("node:fs");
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

const schema = statements(readFileSync(path.join(packages, "sqlite-engine/schema/schema.sql"), "utf8"));
require("./plugins/catalog.cjs")(assets, plugins, schema);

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
