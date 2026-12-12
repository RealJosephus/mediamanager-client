import assert from 'node:assert/strict';
import { chromium } from 'playwright';

// Keep the server's own web client unmodified. It signs in independently and
// shares only the account and movie with the source plugin.
export async function verifyEmbyWeb(t, root, guest, userId, serverId, itemId) {
  assert.equal(root.hostname, '127.0.0.1');
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ locale: 'en-US' });
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) t.diagnostic('Emby Web view ' + new URL(frame.url()).hash.split('?')[0]);
    });
    const local = response => new URL(response.url()).origin === root.origin;
    await page.goto(new URL('/web/index.html', root).href, { waitUntil: 'domcontentloaded' });
    const [login] = await Promise.all([
      page.waitForResponse(response => local(response) && /\/Users\/AuthenticateByName$/i.test(new URL(response.url()).pathname)),
      page.getByText(guest, { exact: true }).filter({ visible: true }).first().click(),
    ]);
    assert.equal(login.status(), 200);
    assert.equal((await login.json()).User.Id, userId);
    await page.waitForURL(/#.*\/home(?:[?]|$)/i);
    const movie = new URL(page.url());
    movie.hash = movie.hash.replace(/\/home.*$/i, '/item?' + new URLSearchParams({ id: itemId, serverId }));
    await page.goto(movie.href);
    const [reply] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return local(response) && url.pathname.toLowerCase().endsWith('/items/' + String(itemId).toLowerCase() + '/playbackinfo') &&
          url.searchParams.get('IsPlayback')?.toLowerCase() === 'true';
      }),
      page.locator('.btnMainPlay:visible').first().click(),
    ]);
    assert.equal(reply.status(), 200);
    const { ErrorCode, MediaSources, PlaySessionId } = await reply.json();
    t.diagnostic(JSON.stringify({ client: 'Emby Web', operation: 'PlaybackInfo', status: reply.status(),
      error: ErrorCode ?? null, sources: MediaSources?.length ?? 0, session: Boolean(PlaySessionId) }));
    assert.ok(!ErrorCode && MediaSources?.length && PlaySessionId, ErrorCode || 'Missing Emby Web playback session');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('video')).some(video =>
      video.videoWidth === 96 && video.videoHeight === 64 && video.currentTime > 0 && !video.paused));
  } finally { await browser.close(); }
}
