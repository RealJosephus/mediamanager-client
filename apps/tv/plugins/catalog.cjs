const { randomUUID } = require("node:crypto");
const { existsSync, readFileSync, renameSync, rmSync, writeFileSync } = require("node:fs");
const path = require("node:path");

module.exports = function publishCatalog(assets, plugins, schema) {
  const programs = JSON.parse(require("node:child_process").execFileSync(process.execPath,
    [path.join(__dirname, "build-danmaku.mjs"), "--inventory", plugins], {
      env: { ...process.env, TV_PLUGIN_OUTPUT: path.join(path.dirname(assets), "danmaku") },
      encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    }));
  const catalogs = { source: [], "video-shader": [], "playback-filter": [], danmaku: [], "video-mask": [] };
  for (const { manifest, sha256 } of programs) {
    // Keep the validated metadata and the image from the very same build. A
    // separate require of a changed manifest could grant an older image new capabilities.
    const { slot } = manifest;
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid TV program digest');
    const image = JSON.stringify("./danmaku/" + sha256 + ".bundle.js");
    const metadata = JSON.stringify(JSON.stringify(manifest));
    catalogs[slot].push(`{ manifest: JSON.parse(${metadata}), bytecode: () => require(${image}) }`);
  }
  const bundle = Object.entries({ sources: catalogs.source, shaders: catalogs["video-shader"], playbackFilters: catalogs["playback-filter"],
    masks: catalogs["video-mask"], danmaku: catalogs.danmaku }).map(([name, list]) => `exports.${name} = [${list.join(",\n")}];\n`).join("")
    + `exports.schema = ${JSON.stringify(schema)};\n`;
  if (!existsSync(assets) || readFileSync(assets, "utf8") !== bundle) {
    const draft = assets + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(draft, bundle, { flag: "wx" });
      renameSync(draft, assets);
    } finally { rmSync(draft, { force: true }); }
  }
  return programs.map(({ manifest }) => manifest);
};
