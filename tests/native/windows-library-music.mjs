import assert from 'node:assert/strict';
import { once } from 'node:events';

const button = (page, name) => page.getByRole('button', { name, exact: true });
const status = page => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('playback_status'));

export async function playNativeMusic(page, fixture) {
  await button(page, 'Local playback').click();
  await button(page, 'Media library').click();
  await button(page, 'Music').click();
  await button(page, 'The Quartet').click();
  await page.getByRole('button', { name: /Two Sides/ }).click();
  await page.locator('.music-item').filter({ hasText: 'Finale' }).click();
  await button(page, 'Pause').waitFor();
  const revision = (await status(page)).trackRevision;
  assert.ok(revision > 0);
  await button(page, 'Minimize player').click();
  await button(page, 'Photos').click();
  await page.locator('.music-player.compact').getByRole('button', { name: 'Pause' }).click();
  await button(page, 'Lyrics').click();
  await button(page, 'Last verse').click();
  await page.locator('.music-lyrics button[aria-current="time"]').filter({ hasText: 'Last verse' }).waitFor();
  const clock = await status(page);
  assert.equal(clock.trackRevision, revision);
  assert.ok(clock.paused && Math.abs(clock.time - 8.25) < 0.1, JSON.stringify(clock));
  assert.deepEqual(fixture.opened, [fixture.main]);
  assert.ok(fixture.reads.includes(fixture.main), 'libmpv must read the authorized WAV stream');
  const [[stop]] = await Promise.all([once(fixture.events, 'Sessions/Playing/Stopped', { signal: AbortSignal.timeout(15000) }),
    button(page, 'Local playback').click()]);
  assert.ok(Math.abs(stop.PositionTicks / 10_000_000 - 8.25) < 0.1);
}

export async function restoreNativeMusic(page, fixture) {
  await page.locator('.music-player.compact').waitFor();
  await button(page, 'Queue (2)').click();
  assert.deepEqual(await page.locator('.music-item strong').allTextContents(), ['Prelude', 'Finale']);
  assert.equal(await page.locator('.music-item[aria-current] strong').innerText(), 'Finale');
  assert.ok(Math.abs(Number(await page.getByRole('slider').inputValue()) - 8.25) < 0.1);
  assert.deepEqual(fixture.opened, [fixture.main]);
  await button(page, 'Play').click();
  await button(page, 'Pause').waitFor();
  await page.waitForFunction(async () => (await window.__TAURI_INTERNALS__.invoke('playback_status')).time >= 8.15);
  await Promise.all([once(fixture.events, 'Sessions/Playing/Stopped', { signal: AbortSignal.timeout(15000) }),
    button(page, 'Stop playback').click()]);
  assert.deepEqual(fixture.opened, [fixture.main, fixture.main]);
  assert.equal(new Set(fixture.reports.map(event => event.PlaySessionId)).size, 2);
  await button(page, 'Back').click();
  await button(page, 'Close').click();
}
