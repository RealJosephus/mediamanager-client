import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

export async function verifyAccountCopy(t, session, item, admin) {
  const request = async resource => (await admin(resource)).json();
  const post = (resource, body) => admin(resource, 'POST', body);
  const batch = randomUUID().slice(0, 8);
  const create = async name => (await post('Users/New', { Name: name + ' ' + batch })).json();
  const template = await create('Template');
  const first = await create('First');
  const last = await create('Last');
  const to = [first, last];
  const base = 'Users/' + template.Id;
  const source = await request(base);
  assert.equal(source.Policy.IsAdministrator, false);
  const autoplay = !source.Configuration.EnableNextEpisodeAutoPlay;
  const downloads = !source.Policy.EnableContentDownloading;
  await post(base + '/Configuration', { ...source.Configuration, EnableNextEpisodeAutoPlay: autoplay });
  await post(base + '/Policy', { ...source.Policy, EnableContentDownloading: downloads });
  await post(base + '/FavoriteItems/' + item);
  const favorite = async user => (await request('Users/' + user.Id + '/Items/' + item)).UserData.IsFavorite;
  assert.equal(await favorite(template), true);
  for (const recipient of to) assert.equal(await favorite(recipient), false);

  const editor = await session.loadAdminState('user:' + template.Id);
  const page = editor.pages.find(entry => entry.value === 'user-copy:' + template.Id);
  assert.ok(page);
  const open = async () => {
    const view = await session.loadAdminState(page.value);
    assert.ok(validateUiSchema(view.schema).valid);
    const fields = view.schema.sections.flatMap(section => section.fields);
    return {
      field: id => fields.find(field => field.id === id),
      perform: (name, values) => session.performAdminAction(name, values, view.baselineSnapshot),
    };
  };
  async function review() {
    const form = await open();
    const options = form.field('copyOptions').options.map(entry => entry.value).sort();
    assert.deepEqual(options, ['userconfiguration', 'userdata', 'userpolicy']);
    const copyTargets = to.map(row => row.Id);
    assert.ok(copyTargets.every(id => form.field('copyTargets').options.some(entry => entry.value === id)));
    assert.equal((await form.perform('reviewCopy', { copyTargets, copyOptions: options })).outcome, 'completed');
    const final = await open();
    assert.ok(final.field('copyPrivileges'));
    for (const row of to) assert.ok(final.field('copyData').confirmMessage.includes(row.Name));
    return final;
  }
  const stale = await review();
  const target = 'Users/' + last.Id;
  const { Configuration } = await request(target);
  await post(target + '/Configuration', { ...Configuration, EnableNextEpisodeAutoPlay: !Configuration.EnableNextEpisodeAutoPlay });
  await assert.rejects(stale.perform('copyData', {}), /configuration-changed/);
  assert.equal(await favorite(first), false);
  const current = await review();
  assert.equal((await current.perform('copyData', {})).outcome, 'completed');
  for (const recipient of to) {
    const copy = await request('Users/' + recipient.Id);
    assert.equal(copy.Name, recipient.Name);
    assert.equal(copy.Configuration.EnableNextEpisodeAutoPlay, autoplay);
    assert.equal(copy.Policy.EnableContentDownloading, downloads);
    assert.equal(copy.Policy.IsAdministrator, false);
    assert.equal(await favorite(recipient), true);
  }
  for (const row of [template, ...to]) {
    const list = await session.loadAdminState('users');
    const result = await session.performAdminAction('deleteUser', { deletedUser: row.Id, confirmName: row.Name }, list.baselineSnapshot);
    assert.equal(result.outcome, 'completed');
  }
  t.diagnostic('Verified policy, configuration and saved favorites for two recipients.');
}
