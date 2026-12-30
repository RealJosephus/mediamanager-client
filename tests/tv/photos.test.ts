import assert from "node:assert/strict";
import { test } from "node:test";
import { adjacentMedia, deviceVideoInput, expiredVideoClock, mediaAddress, mediaLibrary, mediaName, mediaPrefix, networkVideoOptions, sameCachedFile, televisionStream } from "../../apps/tv/media-files.ts";

test("TV cache only publishes media with a recognized prefix and a consistent file length", () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000a00000005a', 'hex');
  const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex');
  for (const header of [png, jpeg]) {
    assert.ok(mediaPrefix('photo', header, 471));
    assert.equal(mediaPrefix('video', header, 471), false);
    assert.equal(mediaPrefix('photo', header, 0), false);
  }
  assert.equal(mediaPrefix('photo', png.subarray(0, 20), 20), false);
  for (const period of [188, 192, 204, 208]) {
    const blob = Buffer.alloc(512);
    for (let offset = period === 192 ? 4 : 0; offset < blob.length; offset += period) blob[offset] = 0x47;
    assert.ok(mediaPrefix('video', blob, 2 ** 34));
    blob[period === 192 ? 4 : 0] = 0;
    assert.equal(mediaPrefix('video', blob, 2 ** 34), false);
  }
  for (const hex of ['1a45dfa39f4286810142f78101', '524946466400000041564920', '000001ba440004000401000003',
    '000000186674797069736f6d', '00000008776964650000001c', '000000016d6461740000000100000005']) {
    const bytes = Buffer.from(hex, 'hex');
    assert.ok(mediaPrefix('video', bytes, 2 ** 34));
    assert.equal(mediaPrefix('photo', bytes, 2 ** 34), false);
  }
  assert.equal(mediaPrefix('video', Buffer.from('000000016d6461740000000100000005', 'hex'), 2 ** 32), false);
  for (const body of ['', '<html>Sign in</html>', '{"error":"Expired signature"}', '<?xml version="1.0"?><Error/>', 'GIF89a image data']) {
    for (const kind of ['photo', 'video'] as const) {
      assert.equal(mediaPrefix(kind, Buffer.from(body), body.length), false);
    }
  }
});

test("TV source options retain the absolute cutoff and only accept the expired decoder's own clock", () => {
  const expiresAtMs = Date.now() + 30_000;
  assert.deepEqual(networkVideoOptions({ sourcePluginId: 'source-test', expiresAtMs }, 'software'), {
    localRecovery: 'software', referrer: '', sourcePluginId: 'source-test', expiresAtMs: String(expiresAtMs),
  });
  assert.equal('expiresAtMs' in networkVideoOptions({}), false);
  assert.equal(networkVideoOptions({ expiresAtMs }, undefined, true).reauthorize, 'true');
  assert.equal('reauthorize' in networkVideoOptions({}, undefined, true), false);
  const prior = { time: 12.25, paused: false, duration: 60, ended: false, trackRevision: 7, levels: { rate: 1.5 } };
  const last = { ...prior, error: 'expired', paused: true, time: 18.625, duration: 0 };
  assert.deepEqual(expiredVideoClock(prior, last), { ...prior, paused: true, time: 18.625 });
  assert.equal(expiredVideoClock(prior, { ...last, trackRevision: 6 }), undefined);
  assert.equal(expiredVideoClock(prior, { ...last, time: Number.NaN }), undefined);
  assert.equal(expiredVideoClock(prior, { ...last, error: undefined }), undefined);
});

test("anonymous streams use the native network command while cached movies use the restricted file property", async () => {
  const calls: unknown[][] = [];
  const surface = { async openNetwork(...args: unknown[]) { calls.push(args); } };
  const address = "https://cdn.example/show?signature=temporary";
  const direct = deviceVideoInput(televisionStream(address)!);
  assert.equal(direct.file, undefined);
  await direct.open!(surface);
  assert.deepEqual(calls, [[address, "show", 0, false, false, {}]]);
  const cached = deviceVideoInput({ uri: "file:///cache/Local.mkv", name: "Local.mkv" });
  assert.equal(cached.file, "file:///cache/Local.mkv");
  assert.equal(cached.open, undefined);
  await assert.rejects(deviceVideoInput({ uri: "https://user@cdn.example/show", name: "show" }).open!(surface));
  assert.equal(calls.length, 1);
});

test("direct TV playback accepts signed HTTPS URLs without putting credentials or query values into labels", () => {
  const uri = "https://media.example/Day%201?signature=hidden";
  assert.deepEqual(televisionStream(uri), { name: "Day 1", uri });
  assert.equal(televisionStream("https://media.example/?signed=secret")?.name, "media.example");
  assert.equal(televisionStream("https://media.example/100%live.m3u8")?.name, "100%live.m3u8");
  for (const address of ["https://user:pw@example.org/a.mp4", "https://example.org/a.mp4#t=10",
    "https://media.example:0/a.mp4", "http://media.example/a.mp4", "https://media.example/dir\\a.mp4"]) {
    assert.equal(televisionStream(address), undefined);
    assert.throws(() => mediaAddress(address, "video"));
  }
});

test("device cache removal checks the confirmed file and restores the nearest surviving tile", () => {
  const file = { uri: "file:///photos/Trees.png", name: "Trees.png", kind: "photo" as const, size: 23, modified: 108 };
  assert.equal(sameCachedFile(file, { ...file }), true);
  for (const change of [{ kind: "video" as const }, { modified: 110 }, { size: 24 },
    { uri: "file:///other/Trees.png" }, { name: "Pond.png" }]) {
    assert.equal(sameCachedFile(file, { ...file, ...change }), false);
  }
  const temporary = { ...file, name: ".download-Trees.png", uri: "file:///photos/.download-Trees.png" };
  assert.equal(sameCachedFile(temporary, temporary), false);
  const files = mediaLibrary(["1", "2", "3"].map(n => ({ uri: "file:///photos/" + n + ".png", isDirectory: false })), "photo");
  assert.equal(adjacentMedia(files, files[1]!.uri), files[2]!.uri);
  assert.equal(adjacentMedia(files, files[2]!.uri), files[1]!.uri);
  assert.equal(adjacentMedia([file], file.uri), undefined);
});

test("the TV cache accepts named photos and preserves signed query strings", () => {
  const url = "https://media.example/Day%201.JPG?signature=test";
  assert.deepEqual(mediaAddress(" " + url, "photo"), { url, name: "Day 1.JPG" });
  for (const input of ["file:///tmp/x.png", "https://user:pw@media.example/p.png",
    "https://media.example/a%2Fb.png", "https://media.example/a%5Cb.png", "https://media.example/%00.png",
    "https://media.example/.partial.png", "https://media.example/p.jpg%ZZ", "https://media.example/p.exe", "invalid"]) {
    assert.throws(() => mediaAddress(input, "photo"));
    assert.throws(() => mediaAddress(input, "video"));
  }
  assert.equal(mediaName("file:///cache/Photo%2525.png", "photo"), "Photo%25.png");
  // H-22: reject filenames whose UTF-8 byte length exceeds the 200-byte cache limit.
  const longAscii = "a".repeat(197) + ".png";
  assert.throws(() => mediaAddress("https://media.example/" + longAscii, "photo"));
  const longCjk = encodeURIComponent("影".repeat(67) + ".mkv");
  assert.throws(() => mediaAddress("https://media.example/" + longCjk, "video"));
  const validCjk = encodeURIComponent("影".repeat(60) + ".mkv");
  assert.equal(mediaAddress("https://media.example/" + validCjk, "video").name, "影".repeat(60) + ".mkv");
});

test("a recycled TV tile is identified by its file URI in natural title order", () => {
  const records = ["Photo%2010.png", ".download-2", "Photo%202.png", "folder.png", "clip.mkv"]
    .map(name => ({ uri: "file:///cache/" + name, isDirectory: name === "folder.png" }));
  assert.deepEqual(mediaLibrary(records, "photo"), [
    { uri: records[2]!.uri, name: "Photo 2.png" }, { uri: records[0]!.uri, name: "Photo 10.png" },
  ]);
  assert.deepEqual(mediaLibrary(records, "video"), [{ uri: records[4]!.uri, name: "clip.mkv" }]);
  assert.deepEqual(mediaAddress("https://media.example/Day%201.MKV", "video"), { url: "https://media.example/Day%201.MKV", name: "Day 1.MKV" });
  assert.throws(() => mediaAddress("https://media.example/channel.m3u8", "video"));
});
