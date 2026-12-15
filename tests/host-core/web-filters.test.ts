import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';
import { createContentFilters } from '../../packages/host-core/src/web-filters.ts';
import { languageHeader, webLanguages } from '../../packages/host-core/src/web-languages.ts';

test('website languages follow exactly one interface tag until explicitly changed', async () => {
  const storage = createScopedStorage(createMemoryBackend(), 'browser', 'default');
  const languages = webLanguages(storage, 'zh-CN');
  assert.deepEqual(await languages(), { followInterface: true, tags: ['zh-CN'] });
  const result = await languages(['zh-cn', 'zh', 'zh-TW', 'zh-CN']);
  assert.deepEqual(result.tags, ['zh-CN', 'zh', 'zh-TW']);
  assert.equal(languageHeader(result.tags), 'zh-CN, zh;q=0.9, zh-TW;q=0.8');
  await assert.rejects(languages(['en\r\nBad: header']));
  await assert.rejects(languages(['en-US-u-nu-arab']));
  const reopened = webLanguages(storage, 'fr-FR');
  assert.deepEqual(await reopened(), result);
  assert.deepEqual(await reopened([]), { followInterface: true, tags: ['fr-FR'] });
});

test('one base list and one per matching language, with durable manual overrides and no downloads while paused', async () => {
  const storage = createScopedStorage(createMemoryBackend(), 'browser', 'default');
  const languages = webLanguages(storage, 'zh-CN');
  await languages(['zh-CN', 'zh', 'zh-TW', 'de-DE']);
  const calls: string[] = [];
  let active = '', fail = false;
  const titles = new Map([['2', 'Base'], ['224', 'Chinese'], ['6', 'German']]);
  const start = () => createContentFilters({ storage, fetch: async url => {
    const id = String(url).match(/(\d+)\.txt$/)![1]!;
    calls.push(id);
    return new Response(fail && id === '224' ? '<html>offline' :
      '! Title: AdGuard ' + titles.get(id) + ' filter\n! Expires: 7 days\n! Version: 1.0\n||ads' + id + '.example^');
  } }, new AbortController().signal, async text => {
    active = text;
    return { ruleCount: text.split('||').length - 1 };
  }, languages);
  const filters = start();
  assert.equal((await filters()).enabled, true);
  const refresh = { kind: 'refresh', dueOnly: true } as const;
  const initial = await filters(refresh);
  assert.deepEqual(calls, ['2', '224', '6']);
  assert.equal(initial.count, 3);
  assert.equal(initial.sources[0]?.version, '1.0');
  assert.ok(initial.nextCheck > Date.now() + 6 * 86400000);
  assert.doesNotMatch(JSON.stringify(initial), /ads224/);
  await filters({ kind: 'enable', id: 'regional-224', enabled: false });
  assert.doesNotMatch(active, /ads224/);
  await filters({ kind: 'enable', id: 'regional-224', enabled: true });
  assert.match(active, /ads224/);
  await filters({ kind: 'remove', id: 'regional-6' });
  await filters({ kind: 'edit', rules: 'example.com##.promoted' });
  assert.match(active, /##\.promoted/);
  await assert.rejects(filters({ kind: 'edit', rules: 'example.com##+js(noop)' }));
  await filters({ kind: 'protection', enabled: false });
  assert.equal(active, '');
  const reopened = start();
  assert.equal((await reopened({ kind: 'refresh' })).enabled, false);
  await reopened({ kind: 'protection', enabled: true });
  await languages(['en']);
  await reopened(refresh);
  assert.doesNotMatch(active, /ads224/);
  await languages(['de', 'zh']);
  await reopened(refresh);
  assert.match(active, /ads224/);
  assert.doesNotMatch(active, /ads6/);
  assert.deepEqual(calls, ['2', '224', '6']);
  fail = true;
  await assert.rejects(reopened({ kind: 'refresh' }), /filters:invalid/);
  assert.match(active, /ads224/);
  assert.equal((await reopened()).sources.find(source => source.id === 'regional-224')?.failed, true);
});
