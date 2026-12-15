import assert from 'node:assert/strict';
import test from 'node:test';
import { hybridDuration, seekClock, synchronizeHybridVideo, type PresentationSample } from '../../packages/libmedia-custom/src/hybrid-playback.ts';

test('hybrid playback uses the original duration when the remuxed element reports an open timeline', () => {
  for (const reported of [NaN, Infinity, undefined, 0xffffffff / 1000, 0, 4]) {
    assert.equal(hybridDuration(1500.25, reported), 1500.25);
  }
  assert.equal(hybridDuration(0, 0xffffffff / 1000), 0);
  assert.equal(hybridDuration(0, 32.25), 32.25);
});

test('a reversed seek rejects queued audio on both sides of the new clock', () => {
  const forward = seekClock(12, 1000);
  assert.equal(forward({ mediaTime: 0.4, performanceTime: 1100 }), false);
  const back = seekClock(6, 1120);
  assert.equal(back({ mediaTime: 6, performanceTime: 1110 }), false);
  assert.equal(back({ mediaTime: 0.45, performanceTime: 1140 }), false);
  assert.equal(back({ mediaTime: 12.1, performanceTime: 1170 }), false);
  assert.equal(back({ mediaTime: 6.05, performanceTime: 1210 }), true);
  assert.equal(back({ mediaTime: 7.25, performanceTime: 2400 }), true);
});

test('hybrid playback keeps the chosen tempo through clock gaps, display prediction and seeks', () => {
  let next: VideoFrameRequestCallback | undefined;
  const video = {
    playbackRate: 1, paused: false, seeking: false, currentTime: 3,
    buffered: { length: 1, start: () => 0, end: () => 10 },
    requestVideoFrameCallback(callback: VideoFrameRequestCallback) { next = callback; return 7; },
    cancelVideoFrameCallback() { next = undefined; },
  };
  let output: { mediaTime: number; performanceTime: number; decoderClock: boolean } | null = null;
  const sync = synchronizeHybridVideo(video, () => output);
  for (const rate of [4, 2, 0.5, 1.25, 1]) {
    sync.setPlaybackRate(rate);
    output = { mediaTime: 3, performanceTime: 800, decoderClock: rate !== 1 };
    next!(800, { mediaTime: 3 + rate / 20, expectedDisplayTime: 850, presentedFrames: 1 } as VideoFrameCallbackMetadata);
    assert.ok(Math.abs(sync.getSyncErrorMs()!) < 0.01);
    output = null;
    next!(1200, { mediaTime: 3, expectedDisplayTime: 1220 } as VideoFrameCallbackMetadata);
    assert.equal(video.playbackRate, rate);
  }
  assert.throws(() => sync.setPlaybackRate(4.25), RangeError);
  assert.equal(seekClock(10, 800, 2)({ mediaTime: 10.8, performanceTime: 1200 }), true);
  assert.equal(seekClock(10, 800, 0.5)({ mediaTime: 10.8, performanceTime: 1200 }), false);
  sync.destroy();
});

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

test('missing video timestamps use the current element clock and still correct late PCM after a seek', () => {
  let next: VideoFrameRequestCallback | undefined, readTime = 12400000, audioTime = 14.9;
  const video = { playbackRate: 1, paused: false, seeking: false, currentTime: 15,
    ownerDocument: { defaultView: { performance: { now: () => readTime } } },
    buffered: { length: 1, start: () => 0, end: () => 100 },
    requestVideoFrameCallback(cb: VideoFrameRequestCallback) { next = cb; return 1; }, cancelVideoFrameCallback() {} };
  const sync = synchronizeHybridVideo(video, () => ({ performanceTime: readTime, mediaTime: audioTime }));
  const frame = () => next!(readTime - 10, { expectedDisplayTime: -12400000, mediaTime: 0, presentedFrames: 0 } as VideoFrameCallbackMetadata);
  frame();
  assert.ok(Math.abs(sync.getSyncErrorMs()! - 100) < 0.01);
  assert.ok(video.playbackRate < 1);
  video.seeking = true;
  frame();
  assert.equal(sync.getSyncErrorMs(), undefined);
  video.seeking = false;
  readTime += 500;
  video.currentTime = 70;
  audioTime = 69.65;
  frame();
  assert.equal(video.currentTime, audioTime);
  readTime += 100;
  video.currentTime = audioTime = 69.75;
  frame();
  assert.equal(sync.getSyncErrorMs(), 0);
  sync.destroy();
});

test('element clock jitter does not change tempo and missing video callbacks cannot freeze sync', () => {
  const events = new EventTarget();
  let next: VideoFrameRequestCallback | undefined, now = 1000, reads = 0, rate = 1, writes = 0;
  const video = Object.assign(events, {
    paused: false, seeking: false, currentTime: 1,
    ownerDocument: { defaultView: { performance: { now: () => now } } },
    buffered: { length: 1, start: () => 0, end: () => 10 },
    requestVideoFrameCallback(cb: VideoFrameRequestCallback) { next = cb; return 1; }, cancelVideoFrameCallback() {},
    playbackRate: 1,
  });
  Object.defineProperty(video, 'playbackRate', { get: () => rate, set: value => { writes++; rate = value; } });
  const sync = synchronizeHybridVideo(video, () => {
    reads++;
    return { performanceTime: now, mediaTime: now / 1000 };
  });
  for (let i = 0; i < 120; i++) {
    now += 1000 / 60;
    video.currentTime = (now + 3 + 2 * Math.sin(i / 6)) / 1000;
    next!(now, { expectedDisplayTime: -10000, mediaTime: 0 } as VideoFrameCallbackMetadata);
    events.dispatchEvent(new Event('timeupdate'));
  }
  assert.equal(writes, 0);
  assert.equal(reads, 120);
  for (let i = 0; i < 10; i++) assert.ok(Number.isFinite(sync.getSyncErrorMs()));
  assert.equal(reads, 120);
  now += 250;
  video.currentTime = now / 1000 + .045;
  events.dispatchEvent(new Event('timeupdate'));
  assert.equal(reads, 121);
  assert.ok(rate < 1);
  for (const state of ['paused', 'seeking'] as const) {
    video[state] = true;
    next!(now, { expectedDisplayTime: now, mediaTime: video.currentTime } as VideoFrameCallbackMetadata);
    assert.equal(sync.getSyncErrorMs(), undefined);
    assert.equal(reads, 121);
    video[state] = false;
  }
  sync.destroy();
  now += 500;
  events.dispatchEvent(new Event('timeupdate'));
  assert.equal(reads, 121);
  assert.equal(rate, 1);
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

test('timestamps the live element read when a submitted picture arrives on an old rendering callback', () => {
  let next: VideoFrameRequestCallback | undefined, readTime = 1000, display = 1000, count = 0;
  const samples: PresentationSample[] = [];
  const video = { playbackRate: 1, paused: false, seeking: false, currentTime: 1,
    ownerDocument: { defaultView: { performance: { now: () => readTime } } },
    buffered: { length: 1, start: () => 0, end: () => 10 },
    requestVideoFrameCallback(cb: VideoFrameRequestCallback) { next = cb; return 1; }, cancelVideoFrameCallback() {} };
  const sync = synchronizeHybridVideo(video, () => ({ performanceTime: readTime, mediaTime: readTime / 1000 }), s => samples.push(s));
  function present(pictureDrift: number, clockDrift: number, callbackAge: number) {
    display += 1000 / 60;
    readTime = display - 2;
    video.currentTime = (display + clockDrift - 2 * video.playbackRate) / 1000;
    next!(readTime - callbackAge, { expectedDisplayTime: display, presentationTime: display - 16.5,
      mediaTime: (display + pictureDrift) / 1000, presentedFrames: ++count } as VideoFrameCallbackMetadata);
    return samples.at(-1)!;
  }
  for (let i = 0; i < 20; i++) present(-14, 3, 0);
  const late = present(-19, 3, 50.7);
  assert.ok(Math.abs(late.driftMs + 19) < 0.001 && Math.abs(late.clockDriftMs - 3) < 0.001);
  assert.ok(Math.abs(late.clockReadTime - late.callbackTime - 50.7) < 0.001);
  assert.equal(late.elementTime, video.currentTime);
  assert.ok(late.controlDriftMs < 0 && present(-20, 3, 0).controlDriftMs < 0 && video.playbackRate > 1);
  const jump = present(270, 270, 52);
  assert.ok(Math.abs(jump.driftMs - 270) < 0.001 && Math.abs(jump.clockDriftMs - 270) < 0.001);
  assert.ok(Math.abs(jump.correctionSeek! - readTime / 1000) < 0.000001);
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

test('acts on two agreed half-frame errors before a 60 Hz picture falls a whole refresh behind', () => {
  for (const sign of [-1, 1]) {
    let callback: VideoFrameRequestCallback | undefined, now = 1000, pictures = 0;
    const video = { playbackRate: 1, paused: false, seeking: false, currentTime: 1,
      buffered: { length: 0, start: () => 0, end: () => 0 },
      requestVideoFrameCallback(cb: VideoFrameRequestCallback) { callback = cb; return 1; }, cancelVideoFrameCallback() {} };
    const measured: PresentationSample[] = [];
    const sync = synchronizeHybridVideo(video, () => ({ performanceTime: now, mediaTime: now / 1000 }), s => measured.push(s));
    function present(clock: number, picture: number) {
      video.currentTime = (now + sign * clock) / 1000;
      callback!(now, { expectedDisplayTime: now, mediaTime: (now + sign * picture) / 1000,
        presentedFrames: ++pictures } as VideoFrameCallbackMetadata);
      now += 1000 / 60;
    }
    for (let i = 0; i < 12; i++) present(0, 0);
    present(10, 14);
    assert.ok(Math.abs(measured.at(-1)!.controlDriftMs) < 8);
    present(10.2, 14.8);
    assert.ok(Math.abs(measured.at(-1)!.controlDriftMs - sign * 14) < 0.001);
    present(10.3, 14.9);
    assert.ok((1 - video.playbackRate) * sign > 0.035);
    present(7.7, 14.6);
    present(7.6, 14.7);
    assert.ok(Math.abs(measured.at(-1)!.controlDriftMs - sign * 14.6) < 0.001);
    present(-3, 14.7);
    assert.ok(Math.abs(measured.at(-1)!.controlDriftMs) < 14);
    sync.destroy();
  }
});

test('bounds high-rate compositor compensation when on-time pictures hide a two-frame clock offset', () => {
  for (const sign of [-1, 1]) {
    let callback: VideoFrameRequestCallback | undefined, now = 1000;
    const video = { playbackRate: 1, paused: false, seeking: false, currentTime: 1,
      buffered: { length: 0, start: () => 0, end: () => 0 },
      requestVideoFrameCallback(cb: VideoFrameRequestCallback) { callback = cb; return 1; }, cancelVideoFrameCallback() {} };
    const observed: PresentationSample[] = [];
    const sync = synchronizeHybridVideo(video, () => ({ performanceTime: now, mediaTime: now / 1000 }), s => observed.push(s));
    for (let frame = 1; frame <= 180; frame++) {
      video.currentTime = now / 1000 + sign * 0.032;
      callback!(now, { expectedDisplayTime: now, mediaTime: now / 1000, presentedFrames: frame } as VideoFrameCallbackMetadata);
      now += 1000 / 60;
    }
    const stable = observed.at(-1)!;
    assert.ok(Math.abs(stable.driftMs) < 0.001);
    assert.ok(stable.controlDriftMs * sign > 15 && stable.controlDriftMs * sign < 16);
    assert.ok((1 - video.playbackRate) * sign > 0.04);
    sync.destroy();
  }
});

test('centers a half-frame element clock offset hidden by on-time pictures', () => {
  for (const sign of [-1, 1]) {
    let callback: VideoFrameRequestCallback | undefined, now = 1000;
    let latest: PresentationSample;
    const video = { playbackRate: 1, paused: false, seeking: false, currentTime: 1,
      buffered: { length: 0, start: () => 0, end: () => 0 },
      requestVideoFrameCallback(cb: VideoFrameRequestCallback) { callback = cb; return 1; }, cancelVideoFrameCallback() {} };
    const sync = synchronizeHybridVideo(video, () => ({ performanceTime: now, mediaTime: now / 1000 }), s => { latest = s; });
    for (let frame = 1; frame <= 180; frame++) {
      video.currentTime = (now + sign * 7.8) / 1000;
      callback!(now, { expectedDisplayTime: now, mediaTime: (now - sign * 0.5) / 1000, presentedFrames: frame
      } as VideoFrameCallbackMetadata);
      now += 1000 / 60;
    }
    assert.ok(Math.abs(latest!.driftMs + sign * 0.5) < 0.001);
    assert.ok(latest!.controlDriftMs * sign > 3 && latest!.controlDriftMs * sign < 5);
    assert.ok((1 - video.playbackRate) * sign > 0.005);
    assert.equal(latest!.correctionSeek, undefined);
    sync.destroy();
  }
});

test('corrects accumulating display cadence error before a whole frame slips with the element clock near lock', () => {
  for (const sign of [-1, 1]) {
    let next: VideoFrameRequestCallback | undefined, display = 1000, media = 1, count = 0;
    let latest: PresentationSample;
    const video = { playbackRate: 1, paused: false, seeking: false, currentTime: 1,
      buffered: { length: 0, start: () => 0, end: () => 0 },
      requestVideoFrameCallback(cb: VideoFrameRequestCallback) { next = cb; return 1; }, cancelVideoFrameCallback() {} };
    const sync = synchronizeHybridVideo(video, () => ({ performanceTime: display, mediaTime: display / 1000 }), s => { latest = s; });
    function present(stepMs: number, clockMs = -3, pictures = 1) {
      media += pictures / 60;
      display += pictures * (1000 / 60 - sign * stepMs);
      video.currentTime = (display + sign * clockMs) / 1000;
      count += pictures;
      next!(display, { expectedDisplayTime: display, mediaTime: media, presentedFrames: count } as VideoFrameCallbackMetadata);
      return latest;
    }
    for (let i = 0; i < 12; i++) present(0);
    for (let i = 0; i < 4; i++) present(1.2);
    present(1.2, -3, 2);
    const growing = present(1.2, -3, 2);
    assert.ok(Math.abs(growing.driftMs - sign * 9.6) < 0.001);
    assert.ok(Math.abs(growing.controlDriftMs - growing.driftMs) < 0.001);
    present(1.2);
    assert.ok((1 - video.playbackRate) * sign > 0.015);
    const catchingUp = present(-1.3);
    assert.ok(Math.abs(catchingUp.controlDriftMs) < Math.abs(catchingUp.driftMs));
    const skipped = present(1000 / 60);
    assert.ok(Math.abs(skipped.controlDriftMs) < 10);
    present(1.2, -10);
    const clockOpposes = present(1.2, -10);
    assert.ok(Math.abs(clockOpposes.controlDriftMs) < 10);
    sync.destroy();
  }
});

test('releases an old speed correction when a presentation jump carries both clocks past the DAC', () => {
  for (const sign of [-1, 1]) {
    let next: VideoFrameRequestCallback | undefined, now = 1000, count = 0;
    const observed: PresentationSample[] = [];
    const video = { playbackRate: 1, paused: false, seeking: false, currentTime: 1,
      buffered: { length: 0, start: () => 0, end: () => 0 },
      requestVideoFrameCallback(cb: VideoFrameRequestCallback) { next = cb; return 1; }, cancelVideoFrameCallback() {} };
    const sync = synchronizeHybridVideo(video, () => ({ performanceTime: now, mediaTime: now / 1000 }), s => observed.push(s));
    function present(elapsed: number, drift: number, clock: number, pictures: number) {
      now += elapsed;
      count += pictures;
      video.currentTime = (now + sign * clock) / 1000;
      next!(now, { expectedDisplayTime: now, mediaTime: (now + sign * drift) / 1000, presentedFrames: count } as VideoFrameCallbackMetadata);
    }
    for (let i = 0; i < 80; i++) present(1000 / 60, -18, 7, 1);
    assert.ok((video.playbackRate - 1) * sign > 0.01);
    present(50, 11, 9, 2);
    assert.ok(observed.at(-1)!.controlDriftMs * sign >= 8.9);
    assert.ok((1 - video.playbackRate) * sign > 0.01);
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

test('releases a fine speed correction when two pictures have crossed a nearly locked element clock', () => {
  for (const sign of [-1, 1]) {
    let callback: VideoFrameRequestCallback | undefined, now = 1000, count = 0;
    const samples: PresentationSample[] = [];
    const video = { playbackRate: 1, paused: false, seeking: false, currentTime: 0,
      buffered: { length: 0, start: () => 0, end: () => 0 },
      requestVideoFrameCallback(cb: VideoFrameRequestCallback) { callback = cb; return 1; }, cancelVideoFrameCallback() {} };
    const sync = synchronizeHybridVideo(video, () => ({ performanceTime: now, mediaTime: now / 1000 }), s => samples.push(s));
    function present(clockMs: number, pictureMs: number) {
      now += 1000 / 60;
      video.currentTime = (now + sign * clockMs) / 1000;
      callback!(now, { expectedDisplayTime: now, mediaTime: (now + sign * pictureMs) / 1000,
        presentedFrames: ++count } as VideoFrameCallbackMetadata);
    }
    for (let i = 0; i < 36; i++) present(3.6, 4);
    assert.ok((1 - video.playbackRate) * sign > 0.006);
    present(3.5, -4.8);
    assert.ok((1 - video.playbackRate) * sign > 0.005);
    present(3.4, -4.5);
    assert.equal(video.playbackRate, 1);
    assert.equal(samples.at(-1)!.controlDriftMs, 0);
    assert.ok(Math.abs(samples.at(-1)!.driftMs + sign * 4.5) < 0.001);
    for (let i = 0; i < 3; i++) present(-10, -13);
    assert.ok((video.playbackRate - 1) * sign > 0.01);
    sync.destroy();
  }
});
