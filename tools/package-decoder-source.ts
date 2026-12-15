import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import engine from '../packages/libmedia-custom/engine.json' with { type: 'json' };

const [engineDir, ffmpegDir, buildDir, manifestFile, destination] = process.argv.slice(2);
if (!engineDir || !ffmpegDir || !buildDir || !manifestFile || !destination) {
  throw new Error('Usage: package-decoder-source.ts ENGINE FFMPEG WASM_DIR MANIFEST DESTINATION');
}
const bundle = resolve(destination);
function git(directory: string, ...args: string[]) {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}
async function sha256(path: string) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}
const build = JSON.parse(await readFile(manifestFile, 'utf8'));
const filename = 'decode/truehd-simd.wasm';
const binary = build.artifacts.find((entry: { file: string }) => entry.file === filename);
const engineRevision = git(engineDir, 'rev-parse', 'HEAD');
if (!binary || build.variant !== 'simd' || build.engineRevision !== engineRevision || build.engineRepository !== engine.repository ||
    (process.env.MM_LIBMEDIA_REVISION && engineRevision !== process.env.MM_LIBMEDIA_REVISION) ||
    git(ffmpegDir, 'rev-parse', 'HEAD') !== engine.ffmpeg.revision ||
    await sha256(join(buildDir, filename)) !== binary.sha256) throw new Error('Hardware validation inputs do not match the build manifest');
await mkdir(bundle);
for (const directory of ['decode', 'licenses', 'source']) await mkdir(join(bundle, directory));
await copyFile(join(buildDir, filename), join(bundle, filename));
const wrapper = 'source/libmedia.tar.gz', ffmpeg = 'source/ffmpeg.tar.gz';
git(engineDir, 'archive', '--format=tar.gz', '--prefix=libmedia/', '-o', join(bundle, wrapper), 'HEAD', 'COPYING.LGPLv3',
  'build', 'packages/avcodec/src/clib', 'packages/cheap', 'packages/common');
git(ffmpegDir, 'archive', '--format=tar.gz', '--prefix=FFmpeg/', '-o', join(bundle, ffmpeg), 'HEAD');
await copyFile('LICENSE', join(bundle, 'LICENSE'));
await copyFile(join(engineDir, 'COPYING.LGPLv3'), join(bundle, 'licenses/libmedia-LGPLv3.txt'));
await copyFile(join(engineDir, 'packages/cheap/LICENSE'), join(bundle, 'licenses/cheap-MIT.txt'));
await copyFile(join(engineDir, 'packages/common/LICENSE'), join(bundle, 'licenses/common-MIT.txt'));
for (const name of ['COPYING.GPLv3', 'COPYING.LGPLv3']) await copyFile(join(ffmpegDir, name), join(bundle, 'licenses', name));
await copyFile('tools/rebuild-decoder.sh', join(bundle, 'rebuild.sh'));
await writeFile(join(bundle, 'THIRD-PARTY-NOTICES.txt'), [
  'MediaManager WebAssembly Decoders (TrueHD / FFmpeg + libmedia)',
  `libmedia wrapper and build scripts — https://github.com/${engine.repository}/tree/${engineRevision}`,
  'See licenses/libmedia-LGPLv3.txt and the copyright notices in source/libmedia.tar.gz.',
  'The vendored cheap and common packages retain their MIT license texts in licenses/ and in the wrapper archive.',
  `FFmpeg and its runtime libraries — https://github.com/${engine.ffmpeg.repository}/tree/${engine.ffmpeg.revision}`,
  'The decoders were built with --enable-gpl and --enable-version3. See LICENSE and licenses/ for the applicable texts.',
  'The FFmpeg and libmedia source archives cover all distributed WebAssembly decoder modules listed under variantArtifacts in build-manifest.json.',
  'Run bash rebuild.sh from the bundle with Node, pnpm and Docker installed to reproduce and verify the included module.',
  '',
].join('\n'));
await writeFile(join(bundle, 'build-manifest.json'), JSON.stringify({
  clientRevision: build.clientRevision, engineRevision, engineRepository: engine.repository,
  ffmpeg: engine.ffmpeg, toolchain: engine.toolchain, variant: build.variant, artifacts: [binary],
  variantArtifacts: build.artifacts,
  sources: [{ file: wrapper, sha256: await sha256(join(bundle, wrapper)) }, { file: ffmpeg, sha256: await sha256(join(bundle, ffmpeg)) }],
}, null, 2) + '\n');
