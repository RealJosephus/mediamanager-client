import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const sidecarTitle = 'Soundtrack recital';

export async function makeLibraryAudioFixture(media) {
  const name = sidecarTitle + ' (2026)', directory = join(media, name);
  await mkdir(directory, { recursive: true });
  const base = join(directory, name);
  const generate = args => execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', ...args], { windowsHide: true });
  const tone = hz => ['-f', 'lavfi', '-i', 'sine=frequency=' + hz + ':sample_rate=48000:duration=30'];
  generate(['-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=12:duration=30', ...tone(330), '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p', '-threads', '1', '-g', '12', '-c:a', 'aac', '-metadata:s:a', 'title=Embedded', base + '.mp4']);
  const paths = { mka: base + '.eng.mka', flac: base + '.fra.flac', dts: base + '.deu.dts' };
  generate([...tone(480), ...tone(960), '-map', '0:a', '-map', '1:a', '-c:a', 'flac',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:0', 'title=Concert',
    '-metadata:s:a:1', 'language=jpn', '-metadata:s:a:1', 'title=Commentary', paths.mka]);
  generate([...tone(660), '-c:a', 'flac', '-metadata', 'title=French mix', paths.flac]);
  generate([...tone(1200), '-c:a', 'dca', '-strict', '-2', '-ac', '2', '-b:a', '768k', paths.dts]);
  await writeFile(join(directory, 'movie.nfo'), '<movie><title>' + sidecarTitle + '</title><year>2026</year><lockdata>true</lockdata></movie>');
  return { movie: base + '.mp4', ...paths };
}
