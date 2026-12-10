import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sidecarTitle } from './library-audio-fixture.mjs';

async function deliveredTone(url) {
  // Discard AAC priming. Count positive zero crossings in decoded 48 kHz mono PCM.
  const { stdout } = await promisify(execFile)('ffmpeg', ['-nostdin', '-v', 'error', '-i', url, '-map', '0:a:0',
    '-ss', '0.25', '-t', '0.5', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'],
  { windowsHide: true, timeout: 30000, encoding: 'buffer' }).catch(() => { throw Error('Could not decode the negotiated audio'); });
  assert.ok(stdout.length >= 46080);
  let crossings = 0;
  for (let n = 2; n < stdout.length; n += 2) {
    if (stdout.readInt16LE(n - 2) <= 0 && stdout.readInt16LE(n) > 0) crossings++;
  }
  return Math.round(crossings * 96000 / stdout.length);
}

// Inspect only the signed-in user's edition and the delivery plan granted to that user.
export async function verifyUpstreamAudio(t, { root, plugin, guest, storage, eventually, kind, version }) {
  let metadata, denied;
  const context = { storage, deviceId: 'sidecar-compatibility', appVersion: '1.0', locale: 'en-US',
    async fetch(input, init) {
      const url = new URL(input);
      assert.equal(url.origin, root.origin);
      assert.doesNotMatch(url.pathname, /\/Audios\//i);
      const response = await fetch(url, init);
      if (url.pathname.endsWith('/PlaybackInfo') && response.ok) {
        const info = await response.clone().json();
        metadata = info.MediaSources?.[0];
        denied = info.ErrorCode;
      }
      return response;
    },
  };
  const reader = await plugin.connectSource({ address: root.origin, username: guest, password: '' }, context);
  try {
    const item = await eventually('sidecar movie', async () => (await reader.browseMovies(sidecarTitle, 0)).entries.find(e => e.title === sidecarTitle));
    const edition = await reader.details(item.id);
    const options = { mediaSourceId: edition.versionId, supportsExternalAudio: true };
    const prepare = index => reader.prepare(item.id, 0, plugin.playbackTypes, true, { ...options, audioStreamIndex: index });
    let plan;
    try { plan = await prepare(); } catch (error) {
      if (denied !== 'PlanLimitExceeded' || error.message !== 'playback-limit') throw error;
      t.diagnostic(kind + ' ' + version + ' declined playback for this ordinary account');
      return;
    }
    const rows = metadata.MediaStreams.filter(s => s.Type === 'Audio' && s.IsExternal).sort((a, b) => a.Index - b.Index);
    t.diagnostic(kind + ' ' + version + ' indexed external audio rows ' + JSON.stringify(rows.map(s =>
      ({ index: s.Index, codec: s.Codec, pathAvailable: !!s.Path, delivery: !!s.DeliveryUrl }))));
    assert.equal(plan.externalAudio, undefined);
    if (kind === 'emby' && version === '4.8.11.0') {
      assert.deepEqual(rows, []);
      assert.equal(plan.serverAudioSelection, undefined);
      assert.deepEqual(plan.audioTracks.map(track => track.index), plan.audioIndices);
      await reader.update(plan.id, 'stop', 0, true);
      return;
    }
    assert.ok(rows.length, 'Expected indexed audio files');
    assert.deepEqual(plan.audioTracks.filter(track => rows.some(row => row.Index === track.index)).map(track => track.index),
      rows.map(row => row.Index));
    await reader.update(plan.id, 'stop', 0, true);
    for (const track of plan.audioTracks.filter(track => rows.some(row => row.Index === track.index))) {
      const selected = await prepare(track.index);
      assert.ok(['DirectStream', 'Transcode'].includes(selected.playMethod));
      assert.equal(selected.audioIndex, track.index);
      assert.equal(selected.externalAudio, undefined);
      assert.equal(new URL(selected.url).origin, root.origin);
      const hz = await deliveredTone(selected.url);
      t.diagnostic('Server row ' + track.index + ' delivered ' + hz + ' Hz');
      const row = rows.find(row => row.Index === track.index);
      const mka = rows.filter(row => row.Path?.toLowerCase().endsWith('.mka'));
      const expected = row.Codec === 'dts' ? 1200 : mka.includes(row) ? [480, 960][mka.indexOf(row)] :
        row.Path?.toLowerCase().endsWith('.flac') ? 660 : undefined;
      if (expected !== undefined) assert.ok(Math.abs(hz - expected) < 30, 'Unexpected tone for server row ' + track.index);
      await reader.update(selected.id, 'stop', 0, true, { audio: track.index });
    }
  } finally { await reader.signOut(); }
}
