import assert from 'node:assert/strict';
import test from 'node:test';
import { synchronizeHybridVideo, type PresentationSample } from '../../packages/libmedia-custom/src/hybrid-playback.ts';

test('uses display and DAC timestamps, handles signed delays and releases the video callback', () => {
  let next: VideoFrameRequestCallback | undefined;
  const video = {
    playbackRate: 1, paused: false, seeking: false, currentTime: 2,
    buffered: { length: 1, start: () => 0, end: () => 10 },
    requestVideoFrameCallback(callback: VideoFrameRequestCallback) { next = callback; return 9; },
    cancelVideoFrameCallback(id: number) { assert.equal(id, 9); next = undefined; },
  };
  let output: { mediaTime: number; performanceTime: number } | null = { mediaTime: 2, performanceTime: 1000 };
  const samples: PresentationSample[] = [];
  const sync = synchronizeHybridVideo(video, () => output, sample => samples.push(sample));
  const present = (now: number, mediaTime: number) => next!(now, { expectedDisplayTime: now + 10, mediaTime,
    presentedFrames: 8, presentationTime: now - 1, processingDuration: 0.005 } as VideoFrameCallbackMetadata);
  present(1000, 2.01);
  assert.ok(Math.abs(samples[0]!.driftMs) < 0.001);
  assert.equal(sync.getSyncErrorMs(), samples[0]!.driftMs);
  assert.equal(video.playbackRate, 1);
  const first = samples[0]!;
  assert.deepEqual([first.outputMediaTime, first.outputPerformanceTime, first.presentedFrames, first.submittedTime,
    first.callbackTime, first.decodeSeconds, first.playbackRate, first.correctionSeek], [2, 1000, 8, 999, 1000, 0.005, 1, undefined]);
  sync.setAudioDelay(300);
  present(1000, 2.01);
  assert.ok(Math.abs(video.currentTime - 2.3) < 0.001);
  assert.equal(samples[1]!.correctionSeek, video.currentTime);
  assert.ok(video.playbackRate > 1);
  sync.setAudioDelay(-300);
  output = { mediaTime: 3, performanceTime: 2000 };
  present(2000, 3.01);
  assert.ok(Math.abs(video.currentTime - 2.7) < 0.001);
  assert.ok(video.playbackRate < 1);
  output = null;
  present(2050, 2.75);
  assert.equal(sync.getSyncErrorMs(), undefined);
  assert.equal(video.playbackRate, 1);
  output = { mediaTime: 3, performanceTime: 1000 };
  present(2100, 2.8);
  assert.equal(samples.length, 3);
  assert.throws(() => sync.setAudioDelay(Infinity), RangeError);
  sync.destroy();
  sync.destroy();
  assert.equal(next, undefined);
});

test('never seeks the media element into an evicted range during drift correction', () => {
  let next: VideoFrameRequestCallback | undefined;
  const video = {
    playbackRate: 1, paused: false, seeking: false, currentTime: 6,
    buffered: { length: 1, start: () => 5, end: () => 8 },
    requestVideoFrameCallback(callback: VideoFrameRequestCallback) { next = callback; return 1; },
    cancelVideoFrameCallback() { next = undefined; },
  };
  const sync = synchronizeHybridVideo(video, () => ({ performanceTime: 1000, mediaTime: 2 }));
  next!(1000, { expectedDisplayTime: 1000, mediaTime: 6 } as VideoFrameCallbackMetadata);
  assert.equal(video.currentTime, 6);
  sync.destroy();
});

test('records skipped and late pictures without chasing them when the continuous clocks agree', () => {
  let next: VideoFrameRequestCallback | undefined, now = 1000;
  const video = { playbackRate: 1, paused: false, seeking: false, currentTime: 2,
    buffered: { length: 1, start: () => 0, end: () => 10 },
    requestVideoFrameCallback(cb: VideoFrameRequestCallback) { next = cb; return 1; }, cancelVideoFrameCallback() {} };
  const measured: number[] = [];
  const sync = synchronizeHybridVideo(video, () => ({ performanceTime: now, mediaTime: video.currentTime }),
    frame => measured.push(frame.driftMs));
  const frame = (offset: number) => {
    next!(now, { mediaTime: video.currentTime + 1 / 60 + offset, expectedDisplayTime: now + 1000 / 60 } as VideoFrameCallbackMetadata);
    assert.equal(video.playbackRate, 1);
    now += 1000 / 60; video.currentTime += 1 / 60;
  };
  for (let i = 0; i < 10; i++) frame(0);
  frame(-2 / 60); frame(-1 / 60); frame(1 / 60);
  for (let i = 0; i < 15; i++) frame(0);
  assert.ok(Math.min(...measured) < -33 && Math.max(...measured) > 16);
  sync.destroy();
});

test('recovers a 150 ms discontinuity within 650 ms when the corrected position is outside the buffer', () => {
  let next: VideoFrameRequestCallback | undefined, audioTime = 0, timestamp = 0;
  const video = {
    playbackRate: 1, paused: false, seeking: false, currentTime: 0.15,
    buffered: { length: 0, start: () => 0, end: () => 0 },
    requestVideoFrameCallback(callback: VideoFrameRequestCallback) { next = callback; return 2; },
    cancelVideoFrameCallback() { next = undefined; },
  };
  const sync = synchronizeHybridVideo(video, () => ({ performanceTime: timestamp, mediaTime: audioTime }));
  for (let frame = 0; frame < 39; frame++) {
    next!(timestamp, { expectedDisplayTime: timestamp, mediaTime: video.currentTime } as VideoFrameCallbackMetadata);
    audioTime += 1 / 60;
    timestamp += 1000 / 60;
    video.currentTime += video.playbackRate / 60;
  }
  assert.ok(Math.abs(video.currentTime - audioTime) < 0.015);
  sync.destroy();
});

test('responds to a sustained phase step in either direction when pictures and the media clock agree', () => {
  for (const sign of [-1, 1]) {
    let next: VideoFrameRequestCallback | undefined, now = 1000;
    const samples: PresentationSample[] = [];
    const video = { playbackRate: 1, paused: false, seeking: false, currentTime: 0,
      buffered: { length: 0, start: () => 0, end: () => 0 },
      requestVideoFrameCallback(cb: VideoFrameRequestCallback) { next = cb; return 1; }, cancelVideoFrameCallback() {} };
    const sync = synchronizeHybridVideo(video, () => ({ performanceTime: now, mediaTime: now / 1000 }),
      sample => samples.push(sample));
    function present(clockMs: number, pictureMs: number) {
      video.currentTime = (now + sign * clockMs) / 1000;
      next!(now, { expectedDisplayTime: now, mediaTime: (now + sign * pictureMs) / 1000 } as VideoFrameCallbackMetadata);
      now += 1000 / 60;
      return samples.at(-1)!;
    }
    for (let i = 0; i < 10; i++) present(0, 0);
    const first = present(29, 32);
    assert.ok(Math.abs(first.controlDriftMs) < 12);
    const second = present(30, 31);
    assert.ok(Math.abs(second.controlDriftMs - sign * 29) < 0.001);
    assert.ok(Math.abs(second.clockDriftMs - sign * 30) < 0.001);
    present(30, 31);
    assert.ok((1 - video.playbackRate) * sign > 0.12);
    const reversedPicture = present(5, -21);
    assert.ok(Math.abs(reversedPicture.controlDriftMs) < 15);
    assert.ok(Math.abs(reversedPicture.driftMs + sign * 21) < 0.001);
    sync.destroy();
  }
});

test('follows a sustained high-rate presentation offset while tolerating an isolated late picture', () => {
  for (const sign of [-1, 1]) {
    let callback: VideoFrameRequestCallback | undefined, now = 1000, pictures = 0;
    const samples: PresentationSample[] = [];
    const video = { playbackRate: 1, paused: false, seeking: false, currentTime: 1,
      buffered: { length: 0, start: () => 0, end: () => 0 },
      requestVideoFrameCallback(cb: VideoFrameRequestCallback) { callback = cb; return 1; }, cancelVideoFrameCallback() {} };
    const sync = synchronizeHybridVideo(video, () => ({ performanceTime: now, mediaTime: now / 1000 }), s => samples.push(s));
    function present(offsetMs: number) {
      video.currentTime = (now + sign * 3) / 1000;
      callback!(now, { expectedDisplayTime: now, mediaTime: (now + sign * offsetMs) / 1000,
        presentedFrames: ++pictures } as VideoFrameCallbackMetadata);
      now += 1000 / 60;
    }
    for (let i = 0; i < 12; i++) present(0);
    present(31);
    assert.ok(Math.abs(samples.at(-1)!.controlDriftMs) < 6);
    for (let i = 0; i < 8; i++) present(31);
    assert.ok(samples.at(-1)!.controlDriftMs * sign > 12);
    assert.ok((1 - video.playbackRate) * sign > 0.025);
    assert.ok(Math.abs(samples.at(-1)!.driftMs - sign * 31) < 0.001);
    sync.destroy();
  }
});

test('holds fine corrections through a missing clock sample and reports the raw reacquisition error', () => {
  let next: VideoFrameRequestCallback | undefined, now = 1000, clockAvailable = true;
  const samples: PresentationSample[] = [];
  const video = { playbackRate: 1, paused: false, seeking: false, currentTime: 0,
    buffered: { length: 0, start: () => 0, end: () => 0 },
    requestVideoFrameCallback(cb: VideoFrameRequestCallback) { next = cb; return 1; }, cancelVideoFrameCallback() {} };
  const sync = synchronizeHybridVideo(video, () => clockAvailable ? { mediaTime: now / 1000, performanceTime: now } : null,
    sample => samples.push(sample));
  function frame(presentationOffset = 0) {
    video.currentTime = now / 1000 + 0.006;
    next!(now, { expectedDisplayTime: now, mediaTime: video.currentTime + presentationOffset } as VideoFrameCallbackMetadata);
    now += 1000 / 60;
  }
  for (let i = 0; i < 10; i++) frame();
  const fine = video.playbackRate;
  assert.ok(fine < 1 && fine > 0.97);
  clockAvailable = false;
  frame();
  assert.equal(sync.getSyncErrorMs(), undefined);
  assert.equal(video.playbackRate, fine);
  clockAvailable = true;
  frame(-0.027);
  assert.equal(samples.at(-1)?.missingClockFrames, 1);
  assert.ok(samples.at(-1)!.driftMs < -20 && video.playbackRate < 1);
  clockAvailable = false;
  for (let i = 0; i < 8; i++) frame();
  assert.equal(video.playbackRate, 1);
  clockAvailable = true;
  frame(-0.027);
  assert.equal(samples.at(-1)?.missingClockFrames, 8);
  assert.ok(video.playbackRate < 1);
  video.paused = true;
  frame();
  assert.equal(video.playbackRate, 1);
  sync.destroy();
});
