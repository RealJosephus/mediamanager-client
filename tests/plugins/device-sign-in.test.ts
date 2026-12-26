import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryBackend, createScopedStorage, type SourcePluginConnectContext } from '../../packages/plugin-sdk/src/index.ts';
import * as jellyfin from '../../packages/plugins/source-jellyfin/catalog.mjs';
import * as mediamanager from '../../packages/plugins/source-mediamanager/catalog.mjs';

const address = 'https://test.invalid/base/';
const device = 'approval-screen', secret = 'private +/&?', code = '019725';
const issued = { Code: code, Secret: secret, DeviceId: device };
const login = { User: { Id: 'e'.repeat(32), Name: 'Reader' }, SessionInfo: { DeviceId: device }, AccessToken: 'access' };

for (const [id, plugin] of Object.entries({ jellyfin, mediamanager })) {
  function context(handle: (path: string, query: URLSearchParams, options: RequestInit) => Response | Promise<Response>): SourcePluginConnectContext {
    return { deviceId: device, appVersion: '1', locale: 'en-US', storage: createScopedStorage(createMemoryBackend(), id, 'screen'),
      async fetch(input, options) {
        const url = new URL(String(input));
        assert.equal(url.origin + '/base/', address);
        assert.ok(url.pathname.startsWith('/base/'));
        assert.ok(options?.signal);
        return handle(url.pathname.slice(6), url.searchParams, options);
      } };
  }

  test(id + ' keeps the secret scoped to the asking screen and redeems an approved code once', async () => {
    let calls = 0, polls = 0, redeemed = 0, authorized = 0;
    const source = context((path, query, init) => {
      calls++;
      const auth = new Headers(init.headers).get('authorization') ?? '';
      if (path === 'QuickConnect/Authorize') {
        authorized++;
        assert.ok(auth.includes('Token="access"'));
        assert.equal(init.method, 'POST');
        assert.equal(query.get('code'), code);
        assert.equal(query.has('secret'), false);
        return authorized === 1 ? new Response(null, { status: 404 }) : Response.json(authorized !== 2);
      }
      assert.equal(auth.includes('Token='), false);
      if (path === 'QuickConnect/Initiate') {
        assert.equal(init.method, 'POST');
        return Response.json(issued);
      }
      if (path === 'QuickConnect/Connect') {
        assert.equal(query.get('secret'), secret);
        return Response.json({ ...issued, Authenticated: ++polls === 2 });
      }
      assert.equal(path, 'Users/AuthenticateWithQuickConnect');
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(String(init.body)), { Secret: secret });
      redeemed++;
      return Response.json(login);
    });
    const signal = new AbortController().signal;
    const challenge = await plugin.beginDeviceSignIn({ address }, source);
    assert.equal(challenge.code, code);
    assert.equal(JSON.stringify(challenge).includes(secret), false);
    assert.equal(await challenge.poll(signal), undefined);
    assert.equal(await source.storage.get('session'), null);
    const session = await challenge.poll(signal);
    assert.ok(session);
    assert.equal(session.userId, login.User.Id);
    assert.equal(session.accountKind, 'user');
    assert.ok(session.approveDeviceSignIn);
    assert.ok(await source.storage.get('session'));
    await assert.rejects(challenge.poll(signal), /device-sign-in-expired/);
    await assert.rejects(session.approveDeviceSignIn('0197x5'), /invalid-device-code/);
    await assert.rejects(session.approveDeviceSignIn(code, AbortSignal.abort()), /device-sign-in-cancelled/);
    assert.deepEqual([calls, redeemed, authorized], [4, 1, 0]);
    for (let n = 0; n < 2; n++) await assert.rejects(session.approveDeviceSignIn(code), /invalid-device-code/);
    await session.approveDeviceSignIn('019 725');
    assert.equal(authorized, 3);
  });

  test(id + ' cannot exchange a different, expired or retired challenge', async () => {
    const signal = new AbortController().signal;
    for (const status of [401, 404]) {
      const disabled = context(() => new Response(null, { status }));
      await assert.rejects(plugin.beginDeviceSignIn({ address }, disabled), /device-sign-in-unavailable/);
    }
    for (const change of [{ Secret: 'other' }, { DeviceId: 'other' }, { Code: '123456' }, { Authenticated: 1 }, null]) {
      const source = context(path => {
        if (path === 'QuickConnect/Initiate') return Response.json(issued);
        assert.equal(path, 'QuickConnect/Connect');
        return change ? Response.json({ ...issued, Authenticated: true, ...change }) : new Response(null, { status: 404 });
      });
      const challenge = await plugin.beginDeviceSignIn({ address }, source);
      await assert.rejects(challenge.poll(signal), change ? /response/ : /device-sign-in-expired/);
      assert.equal(await source.storage.get('session'), null);
    }
    const switched = context(path => Response.json(path === 'QuickConnect/Initiate' ? issued :
      path === 'QuickConnect/Connect' ? { ...issued, Authenticated: true } : { ...login, SessionInfo: { DeviceId: 'another' } }));
    const wrongDevice = await plugin.beginDeviceSignIn({ address }, switched);
    await assert.rejects(wrongDevice.poll(signal), /response/);
    assert.equal(await switched.storage.get('session'), null);

    for (const stage of ['QuickConnect/Connect', 'Users/AuthenticateWithQuickConnect']) {
      const entered = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
      let attempts = 0;
      const source = context(async (path, _, init) => {
        if (path === 'QuickConnect/Initiate') return Response.json(issued);
        if (path === 'Users/AuthenticateWithQuickConnect') attempts++;
        if (path === stage) {
          entered.resolve(init.signal!);
          await release.promise;
        }
        return Response.json(path === 'QuickConnect/Connect' ? { ...issued, Authenticated: true } : login);
      });
      const challenge = await plugin.beginDeviceSignIn({ address }, source);
      const poll = challenge.poll(signal);
      const active = await Promise.race([entered.promise, poll.then(() => assert.fail('Expected a pending request'))]);
      await challenge.dispose?.();
      assert.equal(active.aborted, true);
      release.resolve();
      await assert.rejects(poll, /device-sign-in-cancelled/);
      assert.equal(attempts, stage === 'QuickConnect/Connect' ? 0 : 1);
      assert.equal(await source.storage.get('session'), null);
    }
  });
}
