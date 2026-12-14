import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { glob, readFile, rename, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const [containers, output] = process.argv.slice(2);
const settings = { rules: [{ id: '0', kind: 'regex', enabled: true, pattern: 'OPENING|片头' }], offset: -2.5 };
const external = join(output, 'household.rules'), downloaded = join(output, 'rules.json');
const invalid = join(output, 'invalid.json');
await writeFile(external, '\uFEFF' + JSON.stringify(settings, null, 2).replaceAll('\n', '\r\n'));
await writeFile(invalid, '{"rules":1}');

// Only the XCTest runner writes this mailbox on the freshly created simulator.
// The browser uses the normal Release app and the same page as a human visitor.
async function findMailbox() {
  for (;;) {
    for await (const path of glob('*/Library/Caches/rule-file-browser/cancelled.json', { cwd: containers })) {
      return dirname(join(containers, path));
    }
    await delay(250);
  }
}

async function openTransfer(page, address) {
  // The simulator publishes a new, ephemeral listener for each action. Only a
  // connection failure before the first response is safe to retry. Never
  // replay a pairing attempt or a one-shot transfer.
  const navigation = new URL(address).href;
  let received = false;
  const response = result => { if (result.url() === navigation) received = true; };
  page.on('response', response);
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const document = await page.goto(address, { waitUntil: 'domcontentloaded', timeout: 5000 });
        assert.equal(document?.status(), 200);
        assert.equal(document.url(), navigation);
        return;
      } catch (error) {
        const reason = /net::(ERR_(?:SOCKET_NOT_CONNECTED|CONNECTION_(?:REFUSED|RESET|CLOSED)))/.exec(String(error))?.[1];
        if (received || !reason || attempt >= 3) throw error;
        const connection = await fetch(address, { redirect: 'error', signal: AbortSignal.timeout(2000) })
          .then(async result => { await result.body?.cancel(); return result.status; }, cause => cause.cause?.code ?? cause.name);
        console.log('TV transfer start, browser:', reason, 'HTTP probe:', connection, 'attempt:', attempt);
        await delay(250 * attempt);
      }
    }
  } finally { page.off('response', response); }
}

async function assertClosed(address) {
  const deadline = Date.now() + 3000;
  do {
    try { await (await fetch(address, { signal: AbortSignal.timeout(1000) })).body?.cancel(); }
    catch (error) { if (error.cause?.code === 'ECONNREFUSED') return; }
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail('the TV should have closed its listener');
}

// Send just the metadata. The receiver must enforce its own bound before it
// waits for a body, independently of the size check on the browser file input.
function oversizedHeader(address, code) {
  return new Promise((resolve, reject) => {
    const req = request(new URL('/upload', address), {
      method: 'POST', headers: { 'X-Pairing-Code': code, 'Content-Length': 1024 * 1024 + 1 },
    }, response => { response.resume(); resolve(response.statusCode); });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('TV waited for an oversized body')));
    req.end();
  });
}

const mailbox = await findMailbox();
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  for (const action of ['cancelled', 'menu', 'lockout', 'invalid', 'external', 'download', 'reimport', 'background']) {
    const file = join(mailbox, action + '.json'), receipt = join(mailbox, action + '.result');
    const deadline = Date.now() + 90_000;
    while (!existsSync(file) && Date.now() < deadline) await delay(100);
    try {
      const { address, code } = JSON.parse(await readFile(file, 'utf8'));
      assert.match(code, /^[0-9]{8}$/);
      assert.equal(new URL(address).hostname, '127.0.0.1', 'A simulator transfer must be confined to its host');
      if (!['cancelled', 'menu', 'background'].includes(action)) {
        await openTransfer(page, address);
        assert.equal(await page.locator('html').getAttribute('lang'), 'en-US');
        assert.equal(await page.locator('html').getAttribute('dir'), 'ltr');
        assert.ok(!(await page.content()).includes('{{'), 'all page labels were resolved');
        assert.ok(!(await page.content()).includes(code), 'pairing code is available only on TV');
        const pairing = page.getByLabel('Pairing code on your Apple TV');
        const wrong = (code[0] === '0' ? '1' : '0') + code.slice(1);
        if (action === 'lockout') {
          assert.equal((await page.request.get(address, { headers: { Origin: 'https://other.invalid' } })).status(), 403);
          assert.equal((await page.request.get(address, { headers: { Host: 'other.invalid' } })).status(), 403);
          for (let i = 0; i < 5; i++) {
            assert.equal((await page.request.post(address + '/download', { form: { code: wrong } })).status(), 403);
          }
        } else if (action === 'download') {
          assert.equal(await page.locator('input[type=file]').count(), 0);
          const opaque = await page.request.post(address + '/download', { headers: { Origin: 'null' }, form: { code } });
          assert.equal(opaque.status(), 403, 'An opaque origin must not claim a paired export');
          const denied = await page.request.post(address + '/download', { form: { code: wrong } });
          assert.equal(denied.status(), 403);
          assert.ok(!(await denied.text()).includes(settings.rules[0].pattern));
          await pairing.fill(code);
          const [download, submission] = await Promise.all([
            page.waitForEvent('download'),
            page.waitForRequest(request => request.url() === address + '/download' && request.method() === 'POST'),
            page.getByRole('button', { name: 'Download file' }).click(),
          ]);
          assert.equal(await submission.headerValue('origin'), new URL(address).origin);
          assert.equal(download.suggestedFilename(), 'rules.json');
          await download.saveAs(downloaded);
          assert.equal(await readFile(downloaded, 'utf8'), JSON.stringify(settings, null, 2));
        } else {
          await page.getByLabel('Rules file').setInputFiles(action === 'reimport' ? downloaded : action === 'invalid' ? invalid : external);
          const send = page.getByRole('button', { name: 'Upload file' });
          if (action === 'external') {
            assert.equal((await page.request.post(address + '/download', { form: { code } })).status(), 404);
            assert.equal((await page.request.get(address + '/other')).status(), 404);
            assert.equal((await page.request.get(address, { headers: { 'X-Padding': 'x'.repeat(8192) } })).status(), 431);
            assert.equal(await oversizedHeader(address, code), 413);
            await pairing.fill(wrong);
            await send.click();
            await page.getByRole('status').filter({ hasText: 'Incorrect pairing code' }).waitFor();
          }
          await pairing.fill(code);
          await send.click();
          await page.getByRole('status').filter({ hasText: 'File sent' }).waitFor();
        }
      }
      await assertClosed(address);
      await writeFile(receipt + '.tmp', 'ok');
      await rename(receipt + '.tmp', receipt);
      console.log('Release TV rules file:', action);
    } catch (error) {
      await writeFile(receipt + '.tmp', String(error));
      await rename(receipt + '.tmp', receipt);
      throw error;
    }
  }
} finally { await browser.close(); }
