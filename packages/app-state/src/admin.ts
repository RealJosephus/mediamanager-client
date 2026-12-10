import { useEffect, useRef, useState } from 'react';
import { isInputField, isUiFieldEnabled, isUiFieldVisible, type SourceAdminActionResult, type UiSchemaOption, type UiSchemaSection } from '@mediamanager/plugin-sdk';
import type { createLibraryHub } from './library.ts';

type AdminHost = Pick<ReturnType<typeof createLibraryHub>, 'loadAdminView' | 'saveAdminView' | 'performAdminAction' | 'browseAdminDirectory'>;
type AdminView = Awaited<ReturnType<AdminHost['loadAdminView']>>;

export function useLibraryAdmin(host: AdminHost, slotId: string, presentation?: 'form') {
  const [view, setView] = useState<AdminView>();
  const [draft, setDraft] = useState<Readonly<Record<string, unknown>>>({});
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<SourceAdminActionResult>();
  const [trail, setTrail] = useState<readonly UiSchemaOption[]>([]);
  const currentPage = trail.at(-1)?.value;
  const operation = useRef(false);
  const directories = useRef(new Map<string, { revision: string; trail: readonly string[] }>());

  function apply(next: AdminView) {
    setView(next);
    setDraft(next.values);
  }

  useEffect(() => {
    let active = true;
    directories.current.clear();
    setView(undefined);
    setError(undefined);
    setResult(undefined);
    setBusy(true);
    void host.loadAdminView(slotId, currentPage, presentation).then(next => { if (active) apply(next); }, reason => {
      if (active) setError(reason instanceof Error ? reason.message : 'request');
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [host, slotId, currentPage, presentation]);

  function setValue(id: string, value: unknown) {
    setDraft(current => ({ ...current, [id]: value }));
  }

  function changes(section: UiSchemaSection) {
    return Object.fromEntries(section.fields.filter(field => isUiFieldVisible(field, draft) && isUiFieldEnabled(field, draft)).flatMap(({ id }) =>
      view?.editableFields?.includes(id) && JSON.stringify(view.values[id]) !== JSON.stringify(draft[id]) ? [[id, draft[id]]] : []));
  }

  // Saving another section or completing an action refreshes the snapshot while retaining other drafts.
  // A directory retained that way needs a fresh grant from every parent, starting at the provider's roots.
  async function checkDirectories(snapshot: AdminView, inputs: Readonly<Record<string, unknown>>) {
    for (const [id, selection] of directories.current) {
      if (selection.revision === snapshot.revision || inputs[id] !== selection.trail.at(-1)) continue;
      let parent: string | undefined;
      for (const path of selection.trail) {
        const entries = await host.browseAdminDirectory(slotId, snapshot.revision, id, parent);
        if (!entries.some(entry => entry.value === path)) throw new Error('directory-unavailable');
        parent = path;
      }
      selection.revision = snapshot.revision;
    }
  }

  async function run(perform: (snapshot: AdminView) => Promise<void>) {
    if (!view || operation.current) return false;
    operation.current = true;
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    try { await perform(view); return true; }
    catch (error) {
      const code = error instanceof Error ? error.message : 'request';
      setError(code);
      if (code === 'configuration-changed') {
        await host.loadAdminView(slotId, currentPage, presentation).then(apply, () => undefined);
      }
      return false;
    } finally { operation.current = false; setBusy(false); }
  }

  async function save(section: UiSchemaSection) {
    const changed = changes(section);
    if (Object.keys(changed).length) await run(async snapshot => {
      await checkDirectories(snapshot, changed);
      const next = await host.saveAdminView(slotId, snapshot.revision, changed);
      setView(next);
      setDraft(current => {
        const values = { ...next.values };
        for (const id of next.editableFields ?? []) {
          if (!Object.hasOwn(changed, id) && JSON.stringify(current[id]) !== JSON.stringify(snapshot.values[id])) {
            values[id] = current[id];
          }
        }
        return values;
      });
      setResult({ outcome: 'completed', message: 'Changes saved.' });
    });
  }

  async function act(section: UiSchemaSection, actionId: string) {
    const values = Object.fromEntries(section.fields.filter(field => isInputField(field) && isUiFieldVisible(field, draft) && isUiFieldEnabled(field, draft)
      && !view?.asymmetricProtectedFields?.includes(field.id))
      .map(field => [field.id, draft[field.id]]));
    await run(async snapshot => {
      await checkDirectories(snapshot, values);
      const outcome = await host.performAdminAction(slotId, snapshot.revision, actionId, values);
      setResult(outcome);
      if (outcome.outcome === 'completed') {
        await host.loadAdminView(slotId, currentPage, presentation).then(next => {
          setView(next);
          setDraft(current => ({ ...next.values, ...Object.fromEntries((next.editableFields ?? []).flatMap(id =>
            JSON.stringify(current[id]) !== JSON.stringify(snapshot.values[id]) ? [[id, current[id]]] : [])) }));
        }, () => undefined);
      }
    });
  }

  const dirty = view?.schema.sections.some(section => Object.keys(changes(section)).length > 0) ?? false;
  const saveDocument = (value: string) => run(async snapshot => {
    if (!snapshot.document) throw new Error('forbidden');
    apply(await host.saveAdminView(slotId, snapshot.revision, { [snapshot.document.valueField]: value }));
    setResult({ outcome: 'completed', message: 'Changes saved.' });
  });
  function navigate(next: readonly UiSchemaOption[]) {
    if (busy || dirty) return;
    setBusy(true);
    setView(undefined);
    setTrail(next);
  }
  const documents = view?.pages?.filter(page => page.requiresHtml) ?? [];
  const linked = new Set(view?.schema.sections.flatMap(section => section.fields.filter(field => field.kind === 'sandbox-html-link')
    .map(field => view.values[field.id] ?? field.defaultValue)));
  const pages = view?.pages?.filter(page => !page.requiresHtml || !linked.has(page.value));
  function fieldActions(section: UiSchemaSection) {
    const actionInputs = view?.canPerformActions && section.fields.some(field => field.kind === 'danger-action');
    return {
      canEdit: (id: string) => !view?.asymmetricProtectedFields?.includes(id) && !!(view?.editableFields?.includes(id) || actionInputs),
      act: view?.canPerformActions ? (id: string) => act(section, id) : undefined,
      browse: view?.canBrowseDirectories ? (id: string, parent?: string) => host.browseAdminDirectory(slotId, view.revision, id, parent) : undefined,
      directoryChosen: (id: string, trail: readonly string[]) => { if (view) directories.current.set(id, { revision: view.revision, trail }); },
      document: (pageId: unknown) => {
        const page = documents.find(entry => entry.value === pageId);
        return page && !dirty ? () => navigate([...trail, page]) : undefined;
      },
    };
  }
  return { view, draft, busy, error, result, setValue, changes, save, saveDocument, fieldActions, dirty, trail, pages,
    discard: () => { if (view && !busy) setDraft(view.values); },
    openPage: (option: UiSchemaOption) => navigate([...trail, option]),
    parentPage: () => navigate(trail.slice(0, -1)) };
}

export function adminErrorMessage(code: string): string {
  switch (code) {
    case 'forbidden': return 'This connection does not have administrator access.';
    case 'unauthorized': return 'The server no longer accepts this connection.';
    case 'configuration-changed': return 'The server configuration changed. Review the refreshed settings before saving again.';
    case 'invalid-path-rule': return 'Enter a unique absolute path prefix for every rule.';
    case 'lyric-permission-required': return 'Choose whether this account can manage lyrics before saving its permissions.';
    case 'invalid-setting': return 'Check the value and format of the changed setting.';
    case 'directory-unavailable': return 'The selected directory is no longer available. Browse again to choose a directory.';
    default: return 'The server could not complete the request.';
  }
}
