import assert from 'node:assert/strict';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { setTimeout as wait } from 'node:timers/promises';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';
import { createScriptProfile, type ScriptPrompt, type ScriptRequest, type ScriptServices } from '../../packages/host-core/src/web-scripts.ts';
import { describeScript, matchesPage, newerVersion, pattern } from '../../packages/host-core/src/userscript-metadata.ts';

const id = 'a'.repeat(32);
const profile = { profileId: 'default', label: 'Default', ephemeral: false };
const page = 'https://player.example.org/watch?id=1';
function program(lines: string[], code: string) {
  return ['// ==UserScript==', '// @name Test script', '// @match https://*.example.org/watch*',
    '// @exclude-match https://*.example.org/watch/private*', ...lines.map(line => '// @' + line),
    '// ==/UserScript==', code].join('\n');
}

function document(url = page) {
  const events = new Map<string, () => void>();
  const on = (name: string, handler: () => void) => { events.set(name, handler); };
  const realm = createContext({ URL, crypto, location: new URL(url), document: { addEventListener: on }, addEventListener: on,
    console, atob, TextDecoder, Blob, ReadableStream, setTimeout, clearTimeout });
  runInContext('window = globalThis; top = window', realm);
  return { realm, emit: (name: string) => events.get(name)?.() };
}

function fixture(http?: ScriptServices['http']) {
  const store = createScopedStorage(createMemoryBackend(), 'owner', 'scripts-default');
  const prompts: ScriptPrompt[] = [];
  const lifetime = new AbortController();
  const tabs = new Map<string, ReturnType<typeof document>>();
  const services: ScriptServices = {
    signal: lifetime.signal,
    async confirm(message) { prompts.push(message); return true; },
    http: http ?? async function* () { throw Error('Unexpected request'); },
    async exchange(tab, source) { return runInContext(source, tabs.get(tab)!.realm); },
  };
  return { prompts, services, store, lifetime, tabs,
    async load() {
      const scripts = await createScriptProfile(profile, store, services);
      function open(tab: string, url?: string) {
        const view = document(url);
        tabs.set(tab, view);
        const plan = scripts.prepare(tab);
        if (plan) { runInContext(plan.initialization, view.realm); plan.start(); }
        return view;
      }
      return { scripts, open };
    } };
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check() && Date.now() < deadline) await wait(10);
  assert.ok(check(), 'Script did not reach the expected state');
}

test('only the current script configuration can activate a pending viewport once', async t => {
  const f = fixture();
  t.after(() => f.lifetime.abort());
  const { scripts } = await f.load();
  const script = await scripts.register({ code: program(['grant GM.getValue'], 'void GM.getValue("name")') });
  const disabled = scripts.prepare('pending')!;
  await scripts.enable(script.id, false);
  await scripts.enable(script.id, true);
  assert.throws(disabled.start, /configuration changed/);
  const paused = scripts.prepare('pending')!;
  await scripts.pause('player.example.org', true);
  assert.throws(paused.start, /configuration changed/);
  const retired = scripts.prepare('pending')!;
  scripts.shutdown();
  assert.throws(retired.start, /configuration changed/);
  const current = scripts.prepare('pending')!;
  current.start();
  assert.throws(current.start, /configuration changed/);
});

test('a document-start request survives a native evaluation queued without a callback before commit', async t => {
  let calls = 0;
  const f = fixture(async function* () {
    calls++;
    yield { status: 200, statusText: 'OK', headers: [] };
    yield { data: btoa('hello') };
  });
  t.after(() => f.lifetime.abort());
  const evaluate = f.services.exchange;
  let probe = true;
  f.services.exchange = async (tab, text) => {
    const result = await evaluate(tab, text);
    if (probe) { probe = false; throw Error('Callback dropped'); }
    return result;
  };
  const { scripts, open } = await f.load();
  await scripts.register({ code: program(['run-at document-start', 'connect self', 'grant GM.xmlHttpRequest'],
    'GM.xmlHttpRequest({url: "/events"}).then(event => window.response = event.responseText)') });
  const doc = open('one');
  await until(() => doc.realm.response === 'hello');
  assert.equal(calls, 1);
});

test('match scopes honor host boundaries, path components, protocols, exclusions and activation timing', async t => {
  const f = fixture();
  t.after(() => f.lifetime.abort());
  const { scripts, open } = await f.load();
  const include = pattern('*://*.example.org/watch*live*end');
  for (const address of ['http://example.org/watch/live?end', 'https://a.example.org/watchliveend']) {
    assert.ok(matchesPage(include, new URL(address)));
  }
  for (const address of ['https://fakeexample.org/watchliveend', 'https://example.org/watchliveendx', 'ftp://example.org/watchliveend']) {
    assert.ok(!matchesPage(include, new URL(address)));
  }
  for (const line of ['connect example.org:443', 'grant GM_cookie', 'match file://*/*', 'run-at unknown',
    'require http://unsafe.org/lib.js', 'resource one https://user@example.org/one']) {
    assert.throws(() => describeScript(id, program([line], ''), true));
  }
  await assert.rejects(scripts.register({ code: program([], '}); window.bad = true; (function(){') }));
  assert.equal(f.prompts.length, 0);
  await scripts.register({ code: program(['run-at document-start', 'grant none'], 'window.when = "start"') });
  await scripts.register({ code: program(['run-at document-end'], 'window.when += " end"') });
  await scripts.register({ code: program(['run-at document-idle'], 'window.when += " idle"') });
  const doc = open('one');
  assert.equal(doc.realm.when, 'start');
  doc.emit('DOMContentLoaded');
  assert.equal(doc.realm.when, 'start end');
  doc.emit('load');
  assert.equal(doc.realm.when, 'start end idle');
  assert.equal(open('two', 'https://player.example.org/watch/private').realm.when, undefined);
  assert.equal(open('three', 'https://other.example/watch').realm.when, undefined);
  assert.equal(runInContext('Object.getOwnPropertyNames(window).some(k => k.startsWith("_mm") || k.startsWith("GM"))', doc.realm), false);
  await scripts.pause('player.example.org', true);
  assert.equal((await f.load()).open('paused').realm.when, undefined);
  assert.equal(open('other', 'https://example.org/watch').realm.when, 'start');
});

test('menu commands and value listeners follow the owning document and distinguish remote writes', async t => {
  const f = fixture();
  t.after(() => f.lifetime.abort());
  const { scripts, open } = await f.load();
  const saved = await scripts.register({ code: program(['run-at document-start', 'grant GM_registerMenuCommand',
    'grant GM_unregisterMenuCommand', 'grant GM_addValueChangeListener', 'grant GM_removeValueChangeListener',
    'grant GM_setValue', 'grant GM.deleteValue'], [
    'window.changes = [];',
    'const id = GM_addValueChangeListener("cc", (...args) => changes.push(args));',
    'window.stopListening = () => GM_removeValueChangeListener(id);',
    'window.clear = () => GM.deleteValue("cc");',
    'const key = GM_registerMenuCommand("Show captions", () => {',
    '  GM_setValue("cc", true); GM_setValue("cc", true); GM_unregisterMenuCommand(key);',
    '});',
  ].join('\n')) });
  const first = open('one'), second = open('two');
  await until(() => scripts.commands('one', page).length === 1 && scripts.commands('two', page).length === 1);
  assert.equal(scripts.commands('one', 'https://other.example.org/watch').length, 0);
  const action = scripts.commands('one', page)[0]!;
  const other = scripts.commands('two', page)[0]!;
  assert.equal(action.label, 'Show captions');
  assert.equal(action.id, saved.id);
  assert.notEqual(action.token, other.token);
  assert.ok(action.run());
  await until(() => second.realm.changes.length === 1 && scripts.commands('one', page).length === 0);
  assert.deepEqual(Array.from(first.realm.changes[0]), ['cc', undefined, true, false]);
  assert.deepEqual(Array.from(second.realm.changes[0]), ['cc', undefined, true, true]);
  assert.equal(action.run(), false);
  first.realm.stopListening();
  await second.realm.clear();
  assert.deepEqual(Array.from(second.realm.changes[1]), ['cc', true, undefined, false]);
  assert.equal(first.realm.changes.length, 1);
  await scripts.pause('player.example.org', true);
  assert.equal(other.run(), false);
});

test('promise menu registrations replace an existing ID without reviving old callbacks', async t => {
  const f = fixture();
  t.after(() => f.lifetime.abort());
  const { scripts, open } = await f.load();
  await scripts.register({ code: program(['run-at document-start', 'grant GM.registerMenuCommand', 'grant GM.unregisterMenuCommand'],
    'GM.registerMenuCommand("First", () => window.old = true, {id: "test"});' +
    'window.update = () => GM.registerMenuCommand("Next", () => GM.unregisterMenuCommand("test"), {id: "test"});') });
  const doc = open('one');
  await until(() => scripts.commands('one', page)[0]?.label === 'First');
  const first = scripts.commands('one', page)[0]!;
  await doc.realm.update();
  await until(() => scripts.commands('one', page)[0]?.label === 'Next');
  assert.equal(first.run(), false);
  const next = scripts.commands('one', page)[0]!;
  assert.ok(next.run());
  await until(() => scripts.commands('one', page).length === 0);
  assert.equal(doc.realm.old, undefined);
  open('one');
  assert.equal(next.run(), false);
});

test('userscript version checks handle numeric components, prereleases and missing versions', () => {
  assert.ok(newerVersion('1.9', '1.10'));
  assert.ok(newerVersion('1.10-beta.9', '1.10-beta.10'));
  assert.ok(newerVersion('1.10-rc.1', '1.10'));
  assert.ok(!newerVersion('1.10', '1.10-rc.1'));
  assert.ok(!newerVersion('1.10', '1.10.0'));
  assert.ok(!newerVersion('1.10', undefined));
  assert.ok(newerVersion(undefined, undefined));
});

test('remote scripts require review, preserve state on refresh and never install a failed download', async t => {
  const source = 'https://update.greasyfork.org/scripts/12345/Example.user.js';
  let code = program(['version 1.0', 'run-at document-start'], 'window.version = 1;');
  let requests = 0, status = 200;
  const f = fixture(async function* (request) {
    requests++;
    assert.equal(request.url, source);
    assert.equal(request.approvedOrigin, 'https://update.greasyfork.org');
    assert.deepEqual(request.headers, []);
    yield { status, statusText: '', headers: [] };
    const body = Buffer.from(code);
    for (let i = 0; i < body.length; i += 1024) yield { data: body.subarray(i, i + 1024).toString('base64') };
  });
  t.after(() => f.lifetime.abort());
  const { scripts } = await f.load();
  const load = (url = source) => scripts.importFromUrl(url, f.lifetime.signal);
  for (const invalid of ['http://example.org/a.user.js', 'https://user@example.org/a.user.js',
    'https://example.org/a.user.js.html', source + '#other']) assert.equal(await load(invalid), 'invalid');
  assert.equal(requests, 0);
  f.services.confirm = async () => false;
  assert.equal(await load(), 'cancelled');
  assert.equal(scripts.list().length, 0);
  f.services.confirm = async message => { f.prompts.push(message); return true; };
  assert.equal(await load(), 'installed');
  const item = scripts.list()[0]!;
  assert.equal(item.sourceUrl, source);
  assert.equal(f.prompts[0]?.install?.code, code);
  assert.equal(await load(), 'unchanged');
  await scripts.enable(item.id, false);
  code = program(['version 1.1', 'run-at document-start'], 'window.version = 2;');
  assert.equal(await load(), 'installed');
  assert.equal(f.prompts.at(-1)?.install?.previous?.version, '1.0');
  assert.equal(scripts.list().length, 1);
  assert.equal(scripts.list()[0]?.enabled, false);
  assert.equal(scripts.list()[0]?.id, item.id);
  code = program(['version 1.0'], 'window.version = 0;');
  assert.equal(await load(), 'unchanged');
  code = program(['namespace other', 'version 2.0'], 'window.version = 3;');
  assert.equal(await load(), 'conflict');
  code = program(['version 2.0'], '').replace('@name Test script', '@name Other');
  assert.equal(await load(), 'conflict');
  assert.equal(f.prompts.length, 2);
  status = 302;
  assert.equal(await load(), 'unavailable');
  status = 200;
  code = '<html>Not a script</html>';
  assert.equal(await load(), 'failed');
  code = 'x'.repeat(1024 * 1024 + 1);
  assert.equal(await load(), 'tooLarge');
  assert.equal((await f.load()).scripts.list()[0]?.version, '1.1');
});

test('dependencies and resources survive restart, failed updates are atomic and values follow the script', async t => {
  const f = fixture(async function* (request) {
    yield { status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']] };
    const source = request.url.endsWith('lib.js') ? 'const suffix = "!"' : 'hello';
    for (const text of [source.slice(0, 1), source.slice(1)]) yield { data: btoa(text) };
  });
  t.after(() => f.lifetime.abort());
  const { scripts, open } = await f.load();
  const code = program(['require https://a.example/lib.js', 'resource greeting https://a.example/hello', 'grant GM_getResourceText',
    'grant GM_getValue', 'grant GM.setValue', 'run-at document-start'], [
    'window.before = GM_getValue("visits", 0);',
    'window.greeting = GM_getResourceText("greeting") + suffix;',
    'GM.setValue("visits", before + 1).then(() => window.saved = true);',
  ].join('\n'));
  const entry = await scripts.register({ code });
  assert.equal(f.prompts[0]?.install?.resources.length, 2);
  const doc = open('one');
  await until(() => doc.realm.saved);
  assert.equal(doc.realm.before, 0);
  assert.equal(doc.realm.greeting, 'hello!');
  scripts.shutdown();
  f.services.http = async function* () { throw Error('Network failed'); };
  const restored = await f.load();
  await assert.rejects(restored.scripts.register({ id: entry.id, code }), /Network failed/);
  const next = restored.open('two');
  assert.equal(next.realm.greeting, 'hello!');
  assert.equal(next.realm.before, 1);
  await until(() => next.realm.saved);
  await restored.scripts.enable(entry.id, false);
  assert.equal(restored.scripts.prepare('disabled'), undefined);
  await restored.scripts.remove(entry.id);
  assert.deepEqual((await f.load()).scripts.list(), []);
});

test('legacy and promise requests stream split UTF-8, enforce @connect and scope approvals to the source and destination', async t => {
  const requests: ScriptRequest[] = [];
  const f = fixture(async function* (request) {
    requests.push(request);
    yield { status: 200, statusText: 'OK', headers: [['content-type', 'text/event-stream']] };
    for (const chunk of [Buffer.from('data: '), Buffer.from([0xc3]), Buffer.from([0xa9, 10, 10])]) yield { data: chunk.toString('base64') };
  });
  t.after(() => f.lifetime.abort());
  const { scripts, open } = await f.load();
  await scripts.register({ code: program(['grant GM_xmlhttpRequest', 'grant GM.xmlHttpRequest',
    'connect api.example.org', 'run-at document-start'], [
    'window.parts = [];',
    'GM_xmlhttpRequest({url: "https://notapi.example.org/", onerror: e => window.denied = e.error});',
    'GM_xmlhttpRequest({url: "https://api.example.org/events", method: "POST", data: "payload",',
    '  onprogress: e => parts.push(e.responseText), onload: async () => {',
    '    const reader = async response => {',
    '      const stream = response.response.getReader();',
    '      const decoder = new TextDecoder();',
    '      let output = "";',
    '      for (;;) { const {value, done} = await stream.read(); if (done) break; output += decoder.decode(value, {stream:true}); }',
    '      window.result = output;',
    '    };',
    '    await GM.xmlHttpRequest({url: "https://api.example.org/stream", responseType:"stream", onloadstart: reader});',
    '  }});',
  ].join('\n')) });
  const first = open('one');
  await until(() => first.realm.denied && first.realm.result);
  assert.match(first.realm.denied, /@connect/);
  assert.deepEqual(Array.from(first.realm.parts), ['data: ', 'data: ', 'data: \u00e9\n\n']);
  assert.equal(first.realm.result, 'data: \u00e9\n\n');
  assert.deepEqual(requests.map(r => [r.method, r.body]), [['POST', 'payload'], ['GET', undefined]]);
  assert.equal(f.prompts.filter(p => p.connection).length, 1);
  const other = open('two', 'https://other.example.org/watch');
  await until(() => other.realm.result);
  assert.equal(f.prompts.filter(p => p.connection).length, 2);
});

test('denial, abort and document replacement stop reads without delivering to another page', async t => {
  let opened = 0, closed = 0;
  const f = fixture(async function* (_, signal) {
    opened++;
    try {
      yield { status: 200, statusText: 'OK', headers: [] };
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    } finally { closed++; }
  });
  t.after(() => f.lifetime.abort());
  const { scripts, open } = await f.load();
  await scripts.register({ code: program(['grant GM_xmlhttpRequest', 'connect api.example.org', 'run-at document-start'],
    'const call = GM_xmlhttpRequest({url:"https://api.example.org/stream", onerror: e => window.reason = e.error, '
      + 'onloadstart: () => window.started = true, onabort: () => window.stopped = true}); window.stopRead = () => call.abort();') });
  f.services.confirm = async () => false;
  const denied = open('one');
  await until(() => denied.realm.reason);
  assert.equal(opened, 0);
  f.services.confirm = async () => true;
  const active = open('two');
  await until(() => active.realm.started);
  active.realm.stopRead();
  await until(() => active.realm.stopped && closed === 1);
  const next = open('three');
  await until(() => next.realm.started);
  const replacement = document('https://other.example/');
  f.tabs.set('three', replacement);
  await until(() => closed === 2);
  assert.equal(replacement.realm.reason, undefined);
  assert.equal(replacement.realm.started, undefined);
  assert.equal(opened, 2);
});
