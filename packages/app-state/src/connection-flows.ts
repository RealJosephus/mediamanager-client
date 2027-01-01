import {
  createMemoryBackend, createScopedStorage, pluginInputValues, validateUiSchema,
  type SourceConnectionFlow, type SourceConnectionPage, type SourceFetch, type SourcePlugin,
  type SourcePluginFieldValues, type UiSchemaDocument, type ScopedStorage,
} from '@mediamanager/plugin-sdk';

export interface ConnectionFlowRequest {
  guideTopic?: string;
  admin?: { slotId: string; revision: string };
  id: string;
  pluginId: string;
  address: string;
  deviceId: string;
}

export interface ConnectionStep extends SourceConnectionPage {
  readonly revision: number;
  /** The endpoint selected by the user, independent of any plugin copy. */
  readonly address: string;
}

export interface ConnectionFlowHost {
  beginConnectionFlow(request: ConnectionFlowRequest): Promise<ConnectionStep>;
  submitConnectionFlow(id: string, revision: number, values: SourcePluginFieldValues): Promise<ConnectionStep>;
  cancelConnectionFlow(id: string): Promise<void>;
}

interface Pending {
  verify?(): Promise<void>;
  pluginId: string;
  address: string;
  controller: AbortController;
  flow?: SourceConnectionFlow;
  page?: ConnectionStep;
  submitting?: boolean;
  cleanup?: Promise<void>;
}

const inputs = new Set(['text', 'secret', 'number', 'switch', 'select', 'multiselect']);
const symbols = new Set(['plus', 'server', 'library', 'history', 'folder', 'edit', 'settings', 'user', 'check', 'download', 'link']);
const blockKinds = new Set(['text', 'identity', 'path', 'fact', 'note', 'warning', 'success']);
function checkedPage(page: SourceConnectionPage, revision: number, address: string): ConnectionStep {
  const validText = (value: string, limit: number) => typeof value === 'string' && value.trim() && value.length <= limit;
  if (!page || !validText(page.title, 256)
    || page.details !== undefined && (!page.details || !validText(page.details.label, 128) || !validText(page.details.text, 8192))
    || page.description !== undefined && !validText(page.description, 8192)
    || page.submitLabel !== undefined && !validText(page.submitLabel, 128)) throw Error('response');
  let schema: UiSchemaDocument | undefined;
  let blocks: SourceConnectionPage['blocks'], choiceHints: SourceConnectionPage['choiceHints'];
  if (page.blocks !== undefined) {
    if (!Array.isArray(page.blocks) || !page.blocks.length || page.blocks.length > 128) throw Error('response');
    blocks = Array.from(page.blocks, block => {
      if (!block || !blockKinds.has(block.kind) || !validText(block.text, 8192) ||
        block.label !== undefined && !validText(block.label, 256)) throw Error('response');
      return { kind: block.kind, text: block.text, ...block.label && { label: block.label } };
    });
    if (blocks.map(row => (row.label ? row.label + '\n' : '') + row.text).join('\n\n') !== page.description)
      throw Error('response');
  }
  let externalUrl: string | undefined;
  let progress: SourceConnectionPage['progress'];
  const interval = page.pollIntervalMs;
  if (interval !== undefined && (!Number.isInteger(interval) || interval < 1000 || interval > 60000 ||
    !page.submitLabel || page.schema !== undefined || page.externalUrl !== undefined)) throw Error('response');
  if (page.progress !== undefined) {
    const { labels, current } = page.progress ?? {};
    if (!Array.isArray(labels) || !labels.length || labels.length > 8
      || !Number.isInteger(current) || current < 0 || current >= labels.length
      || Array.from(labels).some(label => !validText(label, 96))) throw Error('response');
    progress = { labels: [...labels], current };
  }
  if (page.externalUrl !== undefined) {
    const raw = page.externalUrl;
    if (page.schema !== undefined || page.submitLabel !== undefined || typeof raw !== 'string' || raw.length > 4096 ||
        !/^https:\/\//i.test(raw) || /[\u0000-\u0020\\\u007f]/u.test(raw)) throw Error('response');
    try {
      const target = new URL(raw);
      if (target.protocol !== 'https:' || target.username || target.password || target.href.length > 4096) throw Error();
      externalUrl = target.href;
    } catch { throw Error('response'); }
  }
  if (page.schema !== undefined) {
    if (!page.submitLabel) throw Error('response');
    const json = JSON.stringify(page.schema);
    if (!json || json.length > 512 * 1024) throw Error('response');
    const checked = validateUiSchema(JSON.parse(json));
    if (!checked.valid) throw Error('response');
    schema = checked.schema;
    const fields = schema.sections.flatMap(section => section.fields);
    if (fields.length > 128 || fields.some(field => !inputs.has(field.kind)
      || field.kind === 'secret' && field.defaultValue !== undefined)) throw Error('response');
  }
  if (page.returnToSignIn !== undefined && typeof page.returnToSignIn !== 'boolean') throw Error('response');
  if (page.returnToSignIn && (schema || externalUrl || page.submitLabel || interval)) throw Error('response');
  if (page.choiceButtons !== undefined && typeof page.choiceButtons !== 'boolean') throw Error('response');
  if (page.formButtons !== undefined && typeof page.formButtons !== 'boolean') throw Error('response');
  if ((page.choiceHints !== undefined || page.backChoice !== undefined) && !page.choiceButtons) throw Error('response');
  if (page.choiceButtons || page.formButtons) {
    const section = schema?.sections[0], field = section?.fields[0];
    if (schema?.sections.length !== 1 || !section || field?.kind !== 'select' ||
      page.choiceButtons && (page.formButtons || section.fields.length !== 1) ||
      !field.required || field.visibleWhen || field.conditions || !field.options || field.options.length < 2 ||
      field.options.length > 6 || field.options.some(option => option.disabled || !validText(option.label, 128)))
      throw Error('response');
    if (page.choiceHints !== undefined) {
      if (!Array.isArray(page.choiceHints) || page.choiceHints.length !== field.options.length) throw Error('response');
      choiceHints = Array.from(page.choiceHints, hint => {
        if (!hint || !symbols.has(hint.icon) || hint.description !== undefined && !validText(hint.description, 192)
          || hint.primary !== undefined && typeof hint.primary !== 'boolean' || hint.primary && hint.description) throw Error('response');
        return { icon: hint.icon, ...hint.description && { description: hint.description }, ...hint.primary && { primary: true } };
      });
      if (choiceHints.filter(hint => hint.primary).length > 1) throw Error('response');
    }
    if (page.backChoice !== undefined) {
      const index = field.options.findIndex(option => option.value === page.backChoice);
      if (typeof page.backChoice !== 'string' || index < 0 || choiceHints?.[index]?.primary ||
          choiceHints?.[index]?.description) throw Error('response');
    }
    if (page.formButtons && (field.options.length !== 2 || field.defaultValue !== field.options[0]?.value ||
      section.fields.slice(1).some(input => input.visibleWhen?.fieldId !== field.id || input.visibleWhen.equals !== field.defaultValue)))
      throw Error('response');
  }
  return { revision, address, title: page.title, description: page.description, submitLabel: page.submitLabel, schema, externalUrl,
    ...blocks && { blocks }, ...choiceHints && { choiceHints },
    ...page.details && { details: { label: page.details.label, text: page.details.text } },
    ...page.formButtons && { formButtons: true },
    ...page.choiceButtons && { choiceButtons: true }, ...page.backChoice && { backChoice: page.backChoice },
    ...page.returnToSignIn && { returnToSignIn: true },
    ...progress && { progress }, ...interval && { pollIntervalMs: interval } };
}

function endpoint(input: string) {
  try {
    if (typeof input !== 'string' || /[\\?#\s]/.test(input) || !/^https?:\/\/[^/]/i.test(input)) throw Error();
    const url = new URL(input);
    if (url.port === '0' || url.username || url.password) throw Error();
    return url.href.replace(/\/+$/, '');
  } catch { throw Error('address'); }
}

export function connectionFlows(options: {
  admin?(pluginId: string, slotId: string, revision: string): {
    storage: ScopedStorage; address: string; deviceId: string; verify(): Promise<void>;
  };
  resolve(pluginId: string): SourcePlugin | undefined;
  version: string;
  locale(): string;
  nativeTransport?: boolean;
  fetchSource?: (address: string, pluginId: string) => SourceFetch;
}) {
  const pending = new Map<string, Pending>();
  async function retire(id: string, item: Pending) {
    if (pending.get(id) === item) pending.delete(id);
    item.controller.abort();
    if (item.flow) await (item.cleanup ??= Promise.resolve().then(() => item.flow?.dispose?.()));
  }
  function ensureCurrent(id: string, item: Pending) {
    if (item.controller.signal.aborted || pending.get(id) !== item || !options.resolve(item.pluginId)) throw Error('closed');
  }
  async function present(id: string, item: Pending, page: SourceConnectionPage) {
    await item.verify?.();
    ensureCurrent(id, item);
    const step = checkedPage(page, (item.page?.revision ?? 0) + 1, item.address);
    if (step.pollIntervalMs && typeof item.flow?.poll !== 'function') throw Error('response');
    if (step.returnToSignIn && (item.verify || !item.page)) throw Error('response');
    if (!step.submitLabel) await retire(id, item);
    else item.page = step;
    // Keep an independent schema for validation even on an in-process TV host.
    return JSON.parse(JSON.stringify(step)) as ConnectionStep;
  }
  const host: ConnectionFlowHost = {
    async beginConnectionFlow({ id, pluginId, address: input, deviceId, guideTopic, admin }) {
      const plugin = options.resolve(pluginId);
      if (!plugin) throw Error('forbidden');
      if (!plugin.manifest.sourceCapabilities?.includes('connectionFlow') || !plugin.beginConnectionFlow) throw Error('unsupported');
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || pending.has(id) || !deviceId || deviceId.length > 256) throw Error('request');
      const address = endpoint(input);
      if (guideTopic === undefined && admin !== undefined) throw Error('forbidden');
      const grant = guideTopic && admin && options.admin?.(pluginId, admin.slotId, admin.revision);
      if (guideTopic !== undefined && (!grant || !plugin.manifest.connectionGuide?.topics.find(topic => topic.id === guideTopic)?.action ||
        endpoint(grant.address) !== address || grant.deviceId !== deviceId))
        throw Error('forbidden');
      const item: Pending = { pluginId, address, controller: new AbortController(), verify: grant ? grant.verify : undefined };
      pending.set(id, item);
      try {
        await item.verify?.();
        ensureCurrent(id, item);
        item.flow = await plugin.beginConnectionFlow({
          address, deviceId, appVersion: options.version, locale: options.locale(), ...guideTopic && { guideTopic },
          nativeApi: options.nativeTransport === true && !!plugin.manifest.nativeApiUserAgent,
          signal: item.controller.signal, storage: grant ? grant.storage : createScopedStorage(createMemoryBackend(), pluginId, id),
          fetch: options.fetchSource?.(address, pluginId),
        });
        if (typeof item.flow?.submit !== 'function') throw Error('response');
        return await present(id, item, item.flow.page);
      } catch (error) { await retire(id, item); throw error; }
    },
    async submitConnectionFlow(id, revision, values) {
      const item = pending.get(id);
      if (!item?.flow || !item.page || item.submitting || item.page.revision !== revision) throw Error('configuration-changed');
      ensureCurrent(id, item);
      const inputs = pluginInputValues(item.page.schema, values);
      item.submitting = true;
      try {
        await item.verify?.();
        ensureCurrent(id, item);
        const page = item.page.pollIntervalMs
          ? await item.flow.poll!(item.controller.signal)
          : await item.flow.submit(inputs, item.controller.signal);
        return await present(id, item, page);
      } catch (error) {
        // The server might already have accepted a write. The caller must start a fresh review.
        await retire(id, item);
        throw error;
      } finally { item.submitting = false; }
    },
    async cancelConnectionFlow(id) {
      const item = pending.get(id);
      if (item) await retire(id, item);
    },
  };
  return { host, async cancelAll(pluginId?: string) {
    await Promise.all([...pending].map(([id, item]) => !pluginId || item.pluginId === pluginId ? retire(id, item) : undefined));
  } };
}
