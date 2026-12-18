import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveObjectURL } from 'node:buffer';
import { watchPlayedFrames } from '../../apps/web/src/played-frames.ts';

test('a paused seek samples the newly painted image, even across a second seek or close', () => {
  const pending = new Map<number, () => void>();
  const painted: number[] = [];
  let sequence = 0, visible = 0;
  const view = {
    requestAnimationFrame(draw: () => void) { pending.set(++sequence, draw); return sequence; },
    cancelAnimationFrame(id: number) { pending.delete(id); },
  };
  const canvas = {
    width: 0, height: 0, getContext: () => ({ drawImage() { painted.push(visible); } }),
    toBlob(done: BlobCallback) { done(new Blob(['frame'], { type: 'image/jpeg' })); },
  };
  const video = Object.assign(new EventTarget(), {
    currentTime: 0, seeking: false, readyState: 4, HAVE_CURRENT_DATA: 2, videoWidth: 192, videoHeight: 108,
    ownerDocument: { hidden: false, defaultView: view, createElement: () => canvas },
  });
  const frames = watchPlayedFrames(video as unknown as HTMLVideoElement, () => {});
  function seek(seconds: number) {
    video.seeking = true;
    video.dispatchEvent(new Event('seeking'));
    video.currentTime = seconds;
    video.seeking = false;
    video.dispatchEvent(new Event('timeupdate'));
    video.dispatchEvent(new Event('seeked'));
  }
  function paint() {
    for (const [id, draw] of [...pending]) { pending.delete(id); draw(); }
    visible = video.currentTime;
  }
  try {
    seek(12);
    paint();
    assert.equal(frames.at(12), undefined);
    paint();
    assert.ok(frames.at(12));
    seek(18);
    paint();
    seek(24);
    paint();
    paint();
    assert.deepEqual(painted, [0, 12, 24]);
    assert.equal(frames.at(18), undefined);
    seek(31);
    paint();
  } finally { frames.close(); }
  assert.equal(pending.size, 0);
});

test('bounds played frame previews and releases pending captures when the movie closes', () => {
  const callbacks: BlobCallback[] = [];
  const canvas = {
    width: 0, height: 0, getContext: () => ({ drawImage() {} }),
    toBlob(done: BlobCallback) { callbacks.push(done); },
  };
  const video = Object.assign(new EventTarget(), {
    currentTime: 0, seeking: false, readyState: 2, HAVE_CURRENT_DATA: 2, videoWidth: 3840, videoHeight: 2160,
    ownerDocument: { hidden: false, createElement: () => canvas },
  });
  const urls: string[] = [];
  const frames = watchPlayedFrames(video as unknown as HTMLVideoElement, (_, __, url) => urls.push(url));
  const finish = () => {
    const done = callbacks.shift();
    assert.ok(done);
    done(new Blob(['frame'], { type: 'image/jpeg' }));
  };
  const seek = (seconds: number) => { video.currentTime = seconds; video.dispatchEvent(new Event('seeked')); };
  try {
    assert.deepEqual([canvas.width, canvas.height], [160, 90]);
    seek(15);
    assert.equal(callbacks.length, 1);
    finish();
    finish();
    assert.equal(frames.at(15), urls[1]);
    assert.equal(frames.at(10), undefined);
    for (let i = 1; i <= 62; i++) { seek(15 + i * 5); finish(); }
    assert.equal(frames.at(0), urls[0]);
    seek(330);
    finish();
    assert.equal(frames.at(15), undefined);
    assert.equal(resolveObjectURL(urls[1]!), undefined);
    assert.ok(resolveObjectURL(urls[0]!));
    seek(400);
  } finally { frames.close(); }
  finish();
  seek(500);
  assert.equal(callbacks.length, 0);
  assert.equal(urls.length, 65);
  assert.ok(urls.every(url => !resolveObjectURL(url)));
});
