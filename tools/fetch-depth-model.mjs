import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const defaultModelPath = new URL('../packages/plugins/zipdepth/model.json', import.meta.url);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function loadModelDescriptor(manifestPath) {
  const location = manifestPath ? resolve(manifestPath) : defaultModelPath;
  const raw = JSON.parse(await readFile(location, 'utf8'));
  const license = manifestPath
    ? join(dirname(location), raw.licenseFile ?? 'LICENSE')
    : new URL(raw.licenseFile ?? '../packages/plugins/zipdepth/LICENSE', import.meta.url);
  return { model: raw, licensePath: license };
}

async function matches(path, bytes, sha256) {
  try {
    return (await stat(path)).size === bytes && digest(await readFile(path)) === sha256;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function installVerified(temp, path, bytes, sha256) {
  for (let attempt = 0; ; attempt++) {
    try { await rename(temp, path); return; }
    catch (error) {
      if (!['EBUSY', 'EPERM', 'EACCES', 'EEXIST'].includes(error.code)) throw error;
      // Another process may have just installed or opened the same file on Windows.
      if (await matches(path, bytes, sha256)) return;
      if (attempt === 5) throw error;
      await delay(20 * 2 ** attempt);
    }
  }
}

async function fetchModelFile(dir, model, asset, fetcher) {
  const path = join(dir, asset.file);
  if (await matches(path, asset.bytes, asset.sha256)) return path;
  const partial = join(dir, randomUUID() + '.part');
  try {
    const response = await fetcher(new URL(asset.file, model.assetBase), { signal: AbortSignal.timeout(120000) });
    if (!response.ok || !response.body) throw new Error('Model download failed with HTTP ' + response.status);
    const hash = createHash('sha256');
    let bytes = 0;
    const file = await open(partial, 'wx');
    try {
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > asset.bytes) throw new Error('Model download exceeds the declared file size');
        hash.update(chunk);
        await file.writeFile(chunk);
      }
    } finally { await file.close(); }
    if (bytes !== asset.bytes || hash.digest('hex') !== asset.sha256) throw new Error('Model download failed integrity verification');
    await installVerified(partial, path, asset.bytes, asset.sha256);
    return path;
  } finally {
    await rm(partial, { force: true });
  }
}

// The two deflated model files are adjacent in Nightfall's portable ZIP.
async function readArchiveRange(model, start, end, fetcher) {
  const { archiveUrl, archiveBytes } = model.ncnn;
  const response = await fetcher(archiveUrl, {
    headers: { Range: `bytes=${start}-${end}`, 'Accept-Encoding': 'identity' },
    signal: AbortSignal.timeout(120000),
  });
  const exactRange = response.status === 206 && response.headers.get('content-range') === `bytes ${start}-${end}/${archiveBytes}`;
  if ((!exactRange && response.status !== 200) || !response.body) {
    await response.body?.cancel();
    throw new Error('Model archive returned an unexpected HTTP range');
  }
  const packed = Buffer.allocUnsafe(end - start + 1);
  let position = exactRange ? start : 0;
  let written = 0;
  for await (const chunk of response.body) {
    const from = Math.max(0, start - position);
    const to = Math.min(chunk.byteLength, end + 1 - position);
    if (to > from) {
      packed.set(chunk.subarray(from, to), written);
      written += to - from;
    }
    if (written === packed.length) return packed;
    position += chunk.byteLength;
  }
  throw new Error('Model archive ended before the requested files');
}

async function fetchNcnn(dir, model, fetcher) {
  const { graph, weights } = model.ncnn;
  const files = [graph, weights];
  const cached = await Promise.all(files.map(file => matches(join(dir, file.file), file.bytes, file.sha256)));
  if (cached.every(Boolean)) return join(dir, graph.file);
  const start = Math.min(...files.map(file => file.offset));
  const end = Math.max(...files.map(file => file.offset + file.deflateBytes)) - 1;
  const packed = await readArchiveRange(model, start, end, fetcher);
  const temporary = [];
  try {
    for (const file of files) {
      const offset = file.offset - start;
      const data = inflateRawSync(packed.subarray(offset, offset + file.deflateBytes), { maxOutputLength: file.bytes });
      if (data.byteLength !== file.bytes || digest(data) !== file.sha256) throw new Error('Model archive failed integrity verification');
      const partial = join(dir, randomUUID() + '.part');
      temporary.push(partial);
      await writeFile(partial, data, { flag: 'wx' });
    }
    for (const [index, file] of files.entries()) {
      await installVerified(temporary[index], join(dir, file.file), file.bytes, file.sha256);
    }
    return join(dir, graph.file);
  } finally {
    await Promise.all(temporary.map(path => rm(path, { force: true })));
  }
}

export async function fetchDepthModel(format, root, fetcher = fetch, manifestPath) {
  const { model, licensePath } = await loadModelDescriptor(manifestPath);
  if (format !== 'ncnn' && !Object.hasOwn(model.artifacts, format)) throw new Error('Choose tflite, onnx or ncnn');
  const dir = join(root, model.id);
  const license = await readFile(licensePath);
  if (digest(license) !== model.licenseSha256) throw new Error('The model license checksum differs');
  await mkdir(dir, { recursive: true });
  if (!await matches(join(dir, 'LICENSE'), license.byteLength, model.licenseSha256)) {
    const temp = join(dir, randomUUID() + '.license');
    try {
      await writeFile(temp, license, { flag: 'wx' });
      await installVerified(temp, join(dir, 'LICENSE'), license.byteLength, model.licenseSha256);
    } finally { await rm(temp, { force: true }); }
  }
  return format === 'ncnn' ? fetchNcnn(dir, model, fetcher) : fetchModelFile(dir, model, model.artifacts[format], fetcher);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  let manifestPath;
  const manifestFlag = args.indexOf('--manifest');
  if (manifestFlag >= 0) {
    manifestPath = args[manifestFlag + 1];
    args.splice(manifestFlag, 2);
  }
  const [format, dir = '.test-input/models'] = args;
  console.log(await fetchDepthModel(format, dir, fetch, manifestPath));
}
