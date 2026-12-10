const fs = require('node:fs');
const path = require('node:path');

// zip.js's native distribution includes the pure JS DEFLATE codec. Its optional
// load-a-codec-by-URL branch contains import(variable), which Hermes cannot parse.
module.exports = function nativeZip(directory) {
  const source = fs.readFileSync(require.resolve('@zip.js/zip.js/index-native.js'), 'utf8');
  const dynamic = 'setCodecStreams(format, await import(/* webpackIgnore: true */ /* @vite-ignore */ codecURI));';
  if (!source.includes(dynamic)) throw new Error('Review the zip.js native codec loader');
  const bundle = source.replace(dynamic, 'throw new Error("External ZIP codecs are unavailable on TV");');
  const file = path.join(directory, 'reader-zip.cjs');
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== bundle) fs.writeFileSync(file, bundle);
  return file;
};
