import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import engine from '../packages/libmedia-custom/engine.json' with { type: 'json' };
import { decoderExports, inspectPack } from './decoder-pack.ts';

const [directory, output, variant, scope] = process.argv.slice(2);
const variants = new Map([['baseline', ''], ['atomic', '-atomic'], ['simd', '-simd'], ['64', '-64']]);
const suffix = variants.get(variant ?? '');
if (!directory || !output || suffix === undefined || (scope && scope !== '--playback-only')) {
  throw new Error('Usage: node tools/inspect-decoders.ts ENGINE_CHECKOUT OUTPUT_DIR baseline|atomic|simd|64 [--playback-only]');
}
const revision = (cwd: string) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
const engineRevision = revision(directory);
if (process.env.MM_LIBMEDIA_REVISION && engineRevision !== process.env.MM_LIBMEDIA_REVISION) throw new Error('Unexpected engine checkout revision');
const encoders = suffix ? [...engine.encoders, ...engine.additionalAtomicEncoders] : engine.encoders;
const packs = [
  { path: 'decode', families: engine.decoders, exports: decoderExports },
  { path: 'encode', families: encoders, exports: ['encoder_open', 'encoder_encode', 'encoder_receive', 'encoder_close'] },
  { path: 'resample', families: ['resample'], exports: ['resample_init', 'resample_process', 'resample_destroy'] },
  { path: 'scale', families: ['scale'], exports: ['scale_init', 'scale_process', 'scale_destroy'] },
  { path: 'stretchpitch', families: ['stretchpitch'], exports: ['stretchpitch_init', 'stretchpitch_send_samples', 'stretchpitch_receive_samples', 'stretchpitch_destroy'] },
];
const artifacts = [];
for (const pack of packs) {
  if (scope === '--playback-only' && pack.path === 'encode') continue;
  const files = await inspectPack(join(output, pack.path), pack.families, [suffix], pack.exports);
  artifacts.push(...files.map(file => ({ ...file, file: `${pack.path}/${file.file}` })));
}
console.log(JSON.stringify({
  clientRevision: revision('.'), engineRevision, engineRepository: engine.repository,
  ffmpeg: engine.ffmpeg, toolchain: engine.toolchain, variant,
  platform: process.platform, architecture: process.arch, node: process.version, artifacts,
}, null, 2));
