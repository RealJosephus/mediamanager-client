import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';

const button = (page, name) => page.getByRole('button', { name, exact: true });
const status = page => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('playback_status'));

// Poll resolved IPC responses in Node. An async predicate returning a Promise
// can pass waitForFunction's in-page truthiness check before its result arrives.
async function untilClock(page, predicate) {
  const deadline = Date.now() + 15000;
  let clock;
  do {
    clock = await status(page);
    if (predicate(clock)) return clock;
    await delay(25);
  } while (Date.now() < deadline);
  throw Error('Timed out waiting for the playback clock ' + JSON.stringify(clock));
}

export async function playNativeMusic(page, fixture) {
  await button(page, 'Back').click();
  await button(page, 'Files').click();
  await page.locator('.native-stage[data-empty] .native-header').getByRole('button', { name: 'Back', exact: true }).click();
  await button(page, 'Library').click();
  await button(page, 'Music').click();
  await button(page, 'The Quartet').click();
  await page.getByRole('button', { name: /Two Sides/ }).click();
  await button(page, 'Play album').click();
  await button(page, 'Pause').waitFor();
  const first = (await status(page)).trackRevision;
  assert.ok(first > 0);
  await page.waitForFunction(() => document.querySelector('.music-player strong')?.textContent === 'Finale');
  const transition = await status(page);
  assert.equal(transition.musicFrom, first, JSON.stringify(transition));
  assert.equal(fixture.plans[1].lastReport?.path === '/Sessions/Playing/Stopped', false);
  assert.ok(fixture.reads.includes(fixture.intro));
  const revision = (await status(page)).trackRevision;
  assert.ok(revision > 0);
  await button(page, 'Minimize player').click();
  await button(page, 'Library').click();
  await button(page, 'Photos').click();
  await page.locator('.music-player.compact').getByRole('button', { name: 'Pause' }).click();
  await page.locator('.music-player.compact').getByRole('button', { name: /More actions for/ }).click();
  await button(page, 'Lyrics').click();
  await button(page, 'Last verse').click();
  await page.locator('.music-lyrics button[aria-current="time"]').filter({ hasText: 'Last verse' }).waitFor();
  const clock = await status(page);
  assert.equal(clock.trackRevision, revision);
  assert.ok(clock.paused && Math.abs(clock.time - 8.25) < 0.1, JSON.stringify(clock));
  assert.deepEqual(fixture.opened, [fixture.intro, fixture.main]);
  assert.ok(fixture.reads.includes(fixture.main), 'libmpv must read the authorized WAV stream');
  const [[stop]] = await Promise.all([once(fixture.events, 'Sessions/Playing/Stopped', { signal: AbortSignal.timeout(15000) }),
    button(page, 'Local playback').click()]);
  assert.ok(Math.abs(stop.PositionTicks / 10_000_000 - 8.25) < 0.1);
}

export async function restoreNativeMusic(page, fixture) {
  await page.locator('.music-player.compact').waitFor();
  await page.locator('.music-player.compact').getByRole('button', { name: /More actions for/ }).click();
  await button(page, 'Queue (2)').click();
  assert.deepEqual(await page.locator('.music-item strong').allTextContents(), ['Prelude', 'Finale']);
  assert.equal(await page.locator('.music-item[aria-current] strong').innerText(), 'Finale');
  assert.ok(Math.abs(Number(await page.getByRole('slider').inputValue()) - 8.25) < 0.1);
  assert.deepEqual(fixture.opened, [fixture.intro, fixture.main]);
  await button(page, 'Play').click();
  await button(page, 'Pause').waitFor();
  await untilClock(page, clock => !clock.paused && clock.time >= 8.15);
  await button(page, 'Pause').click();
  await button(page, 'Lyrics').click();
  await button(page, 'Coda').click();
  await untilClock(page, clock => clock.paused && Math.abs(clock.time - 18.5) < 0.1);
  await button(page, 'Playback settings').click();
  const field = page.getByRole('group', { name: 'Audio quality' });
  await field.getByRole('button', { expanded: false }).click();
  const [[original]] = await Promise.all([
    once(fixture.events, 'Sessions/Playing/Stopped', { signal: AbortSignal.timeout(15000) }),
    field.getByRole('option', { name: 'MP3 · 96 kbps', exact: true }).click(),
  ]);
  assert.ok(Math.abs(original.PositionTicks / 1e7 - 18.5) < 0.1);
  await field.getByRole('button', { name: /96 kbps/, disabled: false }).waitFor();
  await page.keyboard.press('Escape');
  const tail = fixture.plans.at(-1);
  assert.equal(tail.StartTimeTicks, 150_000_000);
  assert.equal(tail.MediaSourceId, fixture.main);
  assert.equal(tail.MaxStreamingBitrate, 96000);
  const paused = await status(page);
  assert.ok(paused.trackRevision > 0 && paused.paused && Math.abs(paused.time - 3.5) < 0.15, JSON.stringify(paused));
  assert.ok(Math.abs(Number(await page.getByRole('slider', { name: 'Seek', exact: true }).inputValue()) - 18.5) < 0.15);
  const [[start]] = await Promise.all([once(fixture.events, 'Sessions/Playing', { signal: AbortSignal.timeout(15000) }),
    button(page, 'Play').click()]);
  assert.equal(start.PlaySessionId, tail.PlaySessionId);
  assert.ok(Math.abs(start.PositionTicks / 1e7 - 18.5) < 0.5);
  const running = await untilClock(page, clock => clock.trackRevision === paused.trackRevision && !clock.paused && clock.time > 3.75);
  const [[stop]] = await Promise.all([once(fixture.events, 'Sessions/Playing/Stopped', { signal: AbortSignal.timeout(15000) }),
    button(page, 'Stop playback').click()]);
  assert.equal(stop.PlaySessionId, tail.PlaySessionId);
  console.log('Native MP3 clock', JSON.stringify({ start: start.PositionTicks, stop: stop.PositionTicks, paused: paused.time, running: running.time,
    reports: fixture.reports.filter(r => r.PlaySessionId === tail.PlaySessionId).map(r => [r.path, r.PositionTicks]) }));
  assert.ok(stop.PositionTicks > start.PositionTicks && stop.PositionTicks >= 187_500_000 && stop.PositionTicks >= (15 + running.time - 0.01) * 1e7);
  assert.deepEqual(fixture.opened, [fixture.intro, fixture.main, fixture.main, fixture.main]);
  assert.equal(new Set(fixture.reports.map(event => event.PlaySessionId)).size, 4);
  await button(page, 'Back').click();
  await button(page, 'Back').click();
}
