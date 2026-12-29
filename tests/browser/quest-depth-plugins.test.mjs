import { openPanel } from './playback-controls.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { makeDepthFixture, fixtureDescriptor, fixtureId } from '../native/quest-depth-fixture.mjs';

test('a second packaged model can be selected from the headset panel and runs only in its worker', async t => {
  const work = await mkdtemp(join(tmpdir(), 'quest-packages-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const assets = await makeDepthFixture(work);
  const server = await createPlayerServer(process.env.QUEST_PLAYER_DIST);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const scripts = [];
  const catalog = JSON.parse(await readFile(join(assets, 'spatial-depth/catalog.json')));
  const fixture = catalog.find(item => item.id === fixtureId);
  let installed = true;
  await page.context().route('**/spatial-depth/**', async route => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (path === 'spatial-depth/catalog.json') {
      return route.fulfill({ json: [
        ...catalog.filter(item => installed || item.id !== fixtureId),
        { ...fixture, id: 'web-browser', name: 'Conflicting package' },
        { ...fixture, id: 'duplicate-model', name: 'Duplicate model A' },
        { ...fixture, id: 'duplicate-model', name: 'Duplicate model B' },
        { ...fixture, id: 'other-platform', name: 'Incompatible model', requiredHostCapabilities: ['tvRemote'] },
      ] });
    }
    if (!path.endsWith('.json')) scripts.push(path);
    await route.fulfill({ contentType: path.endsWith('.json') ? 'application/json' : 'text/javascript',
      body: await readFile(join(assets, path)) });
  });
  await page.addInitScript(() => {
    window.movie = { title: 'Depth test.mkv', displayAspect: 16 / 9, documentRevision: 1 };
    window.providers = new Map();
    window.activations = [];
    window.__TAURI_INTERNALS__ = { invoke: async (method, args) => {
      if (method === 'library_storage') {
        const request = args.request;
        if (request.operation === 'pluginEnabledStates') return [...window.providers];
        if (request.operation === 'setPluginEnabled') {
          window.activations.push(request.pluginId);
          if (window.pauseGrant) await new Promise(resolve => { window.resumeGrant = resolve; });
          if (!request.onlyIfUnset || !window.providers.has(request.pluginId)) window.providers.set(request.pluginId, request.enabled);
        }
        if (request.operation === 'set') window.depthStorage = request;
      }
      if (method === 'playback_status') return { ...window.movie, time: 0, duration: 60, paused: true,
        ended: false, immersiveAvailable: true, spatialDepthAvailable: true };
      if (method === 'enter_immersive') window.headsetRequest = args;
    } };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native');
  await openPanel(page, 'headset');
  const first = page.getByRole('switch', { name: /ZipDepth/ });
  const studio = page.getByRole('switch', { name: /Studio Depth/ });
  assert.equal(await first.getAttribute('aria-checked'), 'false');
  assert.equal(await studio.getAttribute('aria-checked'), 'false');
  assert.equal(await page.getByRole('switch', { name: /Conflicting|Duplicate|Incompatible/ }).count(), 0);
  await page.getByRole('button', { name: 'Enter headset view' }).click();
  assert.equal(await page.evaluate(() => window.headsetRequest.depth), undefined);
  await first.click(); await studio.click();
  assert.equal(await first.getAttribute('aria-checked'), 'false');
  const delay = page.getByRole('spinbutton', { name: 'Model frame delay' });
  assert.equal(await delay.inputValue(), String(fixtureDescriptor.targetDelayFrames));
  await delay.fill('2');
  assert.deepEqual(scripts, []);
  const enter = page.getByRole('button', { name: 'Enter headset view' });
  const rejected = page.locator('.headset-options [role=alert]');
  installed = false;
  await enter.click();
  await rejected.waitFor();
  assert.deepEqual(await page.evaluate(() => window.activations), [], 'a removed package cannot write an enable preference');
  installed = true;
  await page.evaluate(() => { window.pauseGrant = true; });
  await enter.click();
  await page.waitForFunction(() => !!window.resumeGrant);
  await page.evaluate(async id => {
    // A settings change arrives in this window while the first activation is in flight.
    const sender = new BroadcastChannel('mediamanager.playback.revoked');
    const observed = new BroadcastChannel(sender.name);
    window.providers.set(id, false);
    await new Promise(resolve => { observed.onmessage = resolve; sender.postMessage(id); });
    sender.close(); observed.close();
    window.providers.set(id, true);
    window.pauseGrant = false;
    window.resumeGrant();
  }, fixtureId);
  await rejected.waitFor();
  assert.deepEqual(await page.evaluate(() => window.activations), [fixtureId]);
  assert.deepEqual(scripts, [], 'an old request cannot import a re-enabled descriptor');
  await enter.click();
  await page.waitForFunction(() => window.headsetRequest?.depth);
  assert.deepEqual(await page.evaluate(() => window.headsetRequest.depth), { ...fixtureDescriptor, targetDelayFrames: 2, pluginId: fixtureId, strength: 0.5 });
  const { updatedAt, ...write } = await page.evaluate(() => window.depthStorage);
  assert.ok(Number.isSafeInteger(updatedAt));
  assert.deepEqual(write, { operation: 'set', pluginId: fixtureId, slotId: 'local', key: 'delay', value: '2', requireConnection: false });
  assert.deepEqual(scripts, ['spatial-depth/' + fixtureId + '/code/describe.js']);
  await page.evaluate(() => { window.movie = { title: 'Academy.mkv', documentRevision: 2, displayAspect: 4 / 3 }; });
  await page.getByRole('heading', { name: 'Academy.mkv' }).waitFor();
  await openPanel(page, 'headset');
  assert.equal(await studio.getAttribute('aria-checked'), 'false');
  assert.equal(await first.count(), 0);
});
