import assert from "node:assert/strict";
import { test } from "node:test";
import { mediaAddress, mediaLibrary, mediaName } from "../../apps/tv/media-files.ts";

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
