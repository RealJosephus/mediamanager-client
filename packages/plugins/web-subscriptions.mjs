import { workspaceMessage, localTimestamp } from './localize.mjs';
import { filterMessages } from './subscriptions-labels.mjs';

// The host owns the cache, download policy, rule compiler and update schedule.
// A workspace only requests changes and presents a compact snapshot.
export async function subscriptions(context) {
  const engine = context.webEngine;
  if (!engine.contentFilters) return;
  const tr = filterMessages(context.locale);
  let current = await engine.contentFilters(), closed = false, pending, sync = false;

  async function change(command) {
    if (pending) throw workspaceMessage(tr('busy'));
    pending = engine.contentFilters(command);
    try { current = await pending; }
    catch (error) {
      if (!closed) current = await engine.contentFilters();
      const [prefix, code, id] = error.message.split(':');
      if (prefix !== 'filters') throw error;
      const name = current.sources.find(item => item.id === id)?.title;
      if (code === 'http') throw workspaceMessage('HTTP ' + id);
      if (code === 'rules') throw workspaceMessage(tr('invalidRules'));
      throw workspaceMessage(tr(code, { name }));
    } finally {
      pending = undefined;
      if (sync && !closed) {
        sync = false;
        void change().catch(() => {});
      }
    }
  }

  return {
    tick() {
      if (!closed && !pending && Date.now() >= current.nextCheck) {
        void change({ kind: 'refresh', dueOnly: true }).catch(() => {});
      }
    },
    async languagesChanged() {
      if (pending) sync = true;
      else await change();
    },
    async update({ id, remove, enabled, userRules }) {
      if (userRules !== undefined) return change({ kind: 'edit', rules: userRules });
      if (enabled !== undefined) return change({ kind: id ? 'enable' : 'protection', id, enabled });
      if (remove) return change({ kind: 'remove', id });
      return change(id ? { kind: 'subscribe', id } : { kind: 'refresh' });
    },
    snapshot() { return { ...current, busy: !!pending || current.busy }; },
    close() { closed = true; },
  };
}

export function subscriptionPanel(filters, preferences) {
  const tr = filterMessages(preferences.locale);
  const { count, sources, failed, busy, enabled, userRules, userRulesEnabled } = filters;
  const button = (label, payload = {}, extra) => ({ id: 'subscription', label, payload, disabled: busy, ...extra });
  const toggle = (id, label, pressed) => button(label, { id, enabled: !pressed }, { input: 'switch', pressed });
  const title = count === 1 ? tr('one') : tr('title', { count: count.toLocaleString(preferences.formatLocale ?? preferences.locale) });
  const actions = [
    toggle(undefined, tr('protection'), enabled),
    button(tr(busy ? 'updating' : 'update'), {}, { disabled: busy || !enabled ||
      !sources.some(source => source.enabled || source.automatic && !source.updated) }),
  ];
  const rows = [];
  if (failed && !sources.some(item => item.failed)) rows.push({ key: 'error', title: tr('failed'), actions: [] });
  for (const item of sources) {
    const { id, updated, checked, host, version, title, automatic, regional } = item;
    const label = id === 'adguard' ? tr('adguard') : id === 'regional-224' ? tr('chinese') :
      id === 'adguardTracking' ? 'AdGuard · ' + tr('tracking') :
      id === 'adguardCookies' ? 'AdGuard · ' + tr('cookies') : title;
    const detail = [
      item.failed && tr('failed'), updated && !item.enabled && tr('paused'),
      automatic && tr(regional ? 'regional' : 'automatic'),
      id === 'adguard' && tr('base'), !updated && !automatic && host,
      !updated && automatic && !item.failed && busy && tr('loading'),
    ].filter(Boolean).join(' · ');
    const notes = [version && 'v' + version, item.url,
      updated && tr('updated', { time: localTimestamp(updated, preferences) }),
      checked && checked !== updated && tr('checked', { time: localTimestamp(checked, preferences) }),
    ].filter(Boolean).join('\n');
    rows.push({ key: id, title: label, detail: detail || (version ? 'v' + version : host), notes,
      actions: updated ? [
        toggle(id, label, item.enabled),
        button(tr('remove'), { id, remove: true }, { confirmation: tr('unsubscribeConfirm', { title: label }) }),
      ] : [button(tr(item.failed ? 'retry' : 'subscribe'), { id },
        { confirmation: automatic ? undefined : tr('confirm', { title: label, host }) })] });
  }
  rows.push({ key: 'user', title: tr('custom'), detail: tr('hint'),
    actions: userRules ? [toggle('user', tr('custom'), userRulesEnabled)] : [] });
  const forms = [{ key: 'user-rules', fields: [{ name: 'userRules', label: tr('custom'), multiline: true, value: userRules }],
    submit: button(tr('save')) }];
  return { title, actions, rows, forms, filterLists: tr('lists') };
}
