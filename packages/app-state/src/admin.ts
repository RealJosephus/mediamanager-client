import { different, pathDraftKey, refreshDraft, resetSubmittedSecrets } from './admin-draft.ts';
import { i18n } from '@mediamanager/i18n';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fieldValueError, isInputField, isUiFieldEnabled, isUiFieldVisible, type SourceAdminActionResult, type UiSchemaOption, type UiSchemaSection } from '@mediamanager/plugin-sdk';
import type { createLibraryHub } from './library.ts';

type AdminHost = Pick<ReturnType<typeof createLibraryHub>, 'loadAdminView' | 'previewAdminView' | 'saveAdminView' | 'performAdminAction' | 'cancelAdminAction' | 'browseAdminDirectory' | 'readAdminImage'>;
type AdminView = Awaited<ReturnType<AdminHost['loadAdminView']>>;

export type EditMetadata = (slotId: string, page: string | undefined, title: string, label?: string) => (() => void) | undefined;

/** Enter a provider-supplied page directly, without adding the account's administration root to Back. */
export function useAdminTarget(slots: readonly ConnectionSlot[], unavailable?: readonly string[], locked?: readonly string[]) {
  const t = useMessages();
  const [target, setTarget] = useState<{ slotId: string; profile?: string; item?: { page: string; title: string; label?: string; account: string } }>();
  const account = (slot: ConnectionSlot) => JSON.stringify([slot.pluginId, slot.serverId, slot.userId, slot.deviceId]);
  function available(id: string, item = false, profile = false) {
    return slots.find(slot => slot.slotId === id && slot.enabled
      && (profile ? slot.capabilities.includes('declarativeAccount')
        : slot.capabilities.includes('declarativeAdmin') || item && slot.capabilities.includes('declarativeItemAdmin'))
      && !unavailable?.includes(id) && !locked?.includes(id));
  }
  const slot = target && available(target.slotId, !!target.item, !!target.profile);
  const item = target?.item;
  const owner = target?.profile ?? item?.account;
  const adminSlot = slot && (!owner || account(slot) === owner) ? slot : undefined;
  useEffect(() => {
    if (target && !adminSlot) setTarget(current => current === target ? undefined : current);
  }, [target, adminSlot]);
  const editMetadata: EditMetadata = (slotId, page, title, label) => {
    const origin = page && available(slotId, true);
    if (!origin || !page) return undefined;
    return () => setTarget({ slotId, item: { page, title, label, account: account(origin) } });
  };
  return {
    adminSlot, editMetadata,
    adminEntry: target?.profile && adminSlot ? { value: '', label: [t('home:myAccount'), adminSlot.username].filter(Boolean).join(' · '), account: true as const }
      : item && adminSlot ? { value: item.page, label: (item.label || t('catalog:editMetadata')) + ' · ' + item.title } : undefined,
    adminKey: adminSlot && JSON.stringify([adminSlot.slotId, account(adminSlot), target?.profile, item?.page]),
    openAccount: (slotId: string) => {
      const current = available(slotId, false, true);
      if (current) setTarget({ slotId, profile: account(current) });
    },
    setAdminSlotId: (slotId?: string) => setTarget(slotId ? { slotId } : undefined),
  };
}

export function useLibraryAdmin(host: AdminHost, slotId: string, presentation?: 'form', revision = 0, entry?: UiSchemaOption & { account?: true },
  removed?: (message: string) => void) {
  const [view, setView] = useState<AdminView>();
  const [selection, setSelection] = useState<{ id: string; key?: string }>();
  const [draft, setDraft] = useState<Readonly<Record<string, unknown>>>({});
  const [busy, setBusy] = useState(true);
  const [foreground, showForeground] = useState(true);
  const visibleNow = useRef(true);
  const disclosureRevision = useRef(0);
  const draftRevision = useRef(0);
  const [draftVersion, setDraftVersion] = useState(0);
  const [reviewing, setReviewing] = useState(false);
  const [pending, setPending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const invalidateLive = useCallback(() => setPending(true), []);
  const lastLiveRead = useRef(0);
  const [cancellation, setCancellation] = useState<{ revision: string; actionId: string; requested: boolean }>();
  const [error, setError] = useState<string>();
  const [notice, setResult] = useState<SourceAdminActionResult | 'saved'>();
  const result = notice === 'saved' ? undefined : notice;
  const disclosure = result?.outcome === 'completed' && result.secret ? result : undefined;
  const dismiss = useCallback(() => {
    ++disclosureRevision.current;
    setResult(current => current !== 'saved' && current?.secret ? undefined : current);
  }, []);
  const setForeground = useCallback((visible: boolean) => {
    visibleNow.current = visible;
    if (!visible) dismiss();
    showForeground(visible);
  }, [dismiss]);
  const suspend = useCallback(() => {
    dismiss();
    if (!view?.schema.sections.some(section => section.fields.some(field => field.kind === 'secret'))) return;
    setDraftVersion(++draftRevision.current);
    setDraft(current => resetSubmittedSecrets(view, current, current));
  }, [dismiss, view]);
  // A slow preview, failed reload or reconciliation still owns the draft
  // captured before suspension. Never restore its discarded credentials.
  function recoverDraft(snapshot: AdminView, values: typeof draft) {
    return draftVersion === draftRevision.current ? values : resetSubmittedSecrets(snapshot, values, values);
  }
  function checkPrivateInputs(snapshot: AdminView, values: typeof draft) {
    if (draftVersion === draftRevision.current && visibleNow.current) return;
    if (snapshot.schema.sections.some(group => group.fields.some(field =>
      field.kind === 'secret' && Object.hasOwn(values, field.id) && different(values[field.id], snapshot.values[field.id])))) {
      throw new Error('admin-private-input-expired');
    }
  }
  useEffect(() => {
    if (!disclosure) return;
    const timer = setTimeout(dismiss, 60_000);
    return () => clearTimeout(timer);
  }, [disclosure, dismiss]);
  const [trail, setTrail] = useState<readonly UiSchemaOption[]>([]);
  const currentPage = trail.at(-1)?.value ?? (entry?.account ? undefined : entry?.value);
  const operation = useRef(false);
  const { formatLocale, hourCycle } = useDeviceFormats();
  const viewRevision = JSON.stringify([revision, i18n.resolvedLanguage, formatLocale, hourCycle]);
  const observed = useRef(viewRevision);
  // Separate occurrences of the same provider page can have different
  // criteria. Keep them on the navigation entry, never in the page ID.
  const queries = useMemo(() => ({ root: {}, entries: new WeakMap<object, typeof draft>() }),
    [host, slotId, entry?.account, entry?.value]);
  const frame = trail.at(-1) ?? queries.root;
  const read = (query?: typeof draft) => guard(host.loadAdminView(slotId, currentPage, presentation, { formatLocale, hourCycle },
    entry?.account ? 'account' : undefined, query));
  const load = () => read(queries.entries.get(frame));
  const [conflict, setConflict] = useState<{ locked: string[]; unavailable?: boolean }>();
  const [reload, retry] = useState(0);
  const lifetime = useRef(0);
  const directories = useRef(new Map<string, { revision: string; trail: readonly string[] }>());

  // A different window can remove this account or replace an administrator's
  // credentials between any two reads, including a preview in a nested form.
  function retireSession(reason: unknown) {
    if (!(reason instanceof Error) || reason.message !== 'admin-session-changed') return false;
    ++lifetime.current;
    operation.current = false;
    directories.current.clear();
    queries.entries.delete(queries.root);
    for (const page of trail) queries.entries.delete(page);
    setView(undefined);
    setResult(undefined);
    setDraft({});
    setConflict(undefined);
    setCancellation(undefined);
    setSelection(undefined);
    setReviewing(false);
    setPending(false);
    setRefreshing(false);
    setBusy(false);
    setError(reason.message);
    return true;
  }

  function guard<T>(work: Promise<T>) {
    const token = lifetime.current;
    return work.catch(reason => {
      if (token === lifetime.current) retireSession(reason);
      throw reason;
    });
  }

  function apply(next: AdminView) {
    directories.current.clear();
    setView(next);
    setDraft(next.values);
    setConflict(undefined);
  }

  function refresh(previous: AdminView, current: typeof draft, next: AdminView, review: boolean, saved = {}) {
    current = recoverDraft(previous, current);
    const { values, pending, locked } = refreshDraft(previous, current, next, saved);
    const retained = new Set(pending.map(id => pathDraftKey(next, id)));
    for (const key of directories.current.keys()) if (!retained.has(key)) directories.current.delete(key);
    if (previous.query && next.query?.section === previous.query.section) {
      const inputs = previous.schema.sections.find(group => group.id === previous.query?.section);
      for (const field of next.schema.sections.find(group => group.id === next.query?.section)?.fields ?? []) {
        if (inputs?.fields.some(input => input.id === field.id && input.kind === field.kind) &&
          different(previous.values[field.id], current[field.id])) values[field.id] = current[field.id];
      }
    }
    setView(next);
    setDraft(values);
    if (locked.length || (review && pending.length)) {
      setConflict({ locked });
      setError('configuration-changed');
    } else setConflict(undefined);
  }

  useEffect(() => {
    let active = true;
    ++lifetime.current;
    operation.current = false;
    setPending(false);
    setReviewing(false);
    setRefreshing(false);
    lastLiveRead.current = 0;
    setCancellation(undefined);
    directories.current.clear();
    setConflict(undefined);
    setDraft({});
    setView(undefined);
    setError(undefined);
    setResult(undefined);
    setBusy(true);
    void load().then(next => { if (active) apply(next); }, reason => {
      if (active) setError(reason instanceof Error ? reason.message : 'request');
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; ++lifetime.current; };
  }, [host, slotId, currentPage, presentation, entry?.account, reload]);

  async function reconcile(previous: AdminView, values: typeof draft) {
    const token = lifetime.current;
    try {
      let next = await load();
      if (token !== lifetime.current) return;
      values = recoverDraft(previous, values);
      // Rebuild a dependent section before rebasing its edited inputs. A
      // freshly loaded form only knows the currently saved choices.
      if (next.previewFields?.some(id => previous.previewFields?.includes(id) &&
          different(previous.values[id], values[id]) && different(next.values[id], values[id]))) {
        const selected = Object.fromEntries(next.previewFields.map(id => [id, previous.previewFields?.includes(id) &&
          different(previous.values[id], values[id]) ? values[id] : next.values[id]]));
        next = await guard(host.previewAdminView(slotId, next.revision, selected));
      }
      if (token !== lifetime.current) return;
      refresh(previous, values, next, true);
      return true;
    } catch {
      if (token !== lifetime.current) return;
      setError('refresh-failed');
      setDraft(recoverDraft(previous, values));
      setConflict({ locked: [], unavailable: true });
    }
  }

  useEffect(() => {
    // Keep an outstanding confirmation bound to its original revision. A
    // notification must also leave a one-time credential visible until dismissal.
    if (observed.current === viewRevision || busy || operation.current || reviewing || disclosure || !view) return;
    observed.current = viewRevision;
    const token = lifetime.current;
    operation.current = true;
    setPending(false);
    setBusy(true); setResult(undefined); setError(undefined);
    void reconcile(view, draft).finally(() => {
      if (token === lifetime.current) { operation.current = false; setBusy(false); }
    });
  }, [viewRevision, view, draft, busy, reviewing, disclosure]);

  function setValue(id: string, value: unknown) {
    if (view?.previewFields?.includes(id)) {
      if (busy || !different(draft[id], value)) return;
      const proposed = { ...draft, [id]: value };
      const selected = Object.fromEntries(view.previewFields.map(key => [key, proposed[key]]));
      const token = lifetime.current;
      void run(async snapshot => {
        const next = await host.previewAdminView(slotId, snapshot.revision, selected);
        if (token === lifetime.current) refresh(snapshot, proposed, next, false);
      });
      return;
    }
    if (view && value === '') directories.current.delete(pathDraftKey(view, id));
    setResult(current => current === 'saved' ? undefined : current);
    setDraft(current => ({ ...current, [id]: value }));
  }

  function changes(section: UiSchemaSection) {
    return Object.fromEntries(section.fields.filter(field => isUiFieldVisible(field, draft) && isUiFieldEnabled(field, draft)).flatMap(({ id }) =>
      view?.editableFields?.includes(id) && JSON.stringify(view.values[id]) !== JSON.stringify(draft[id]) ? [[id, draft[id]]] : []));
  }

  // Saving another section or completing an action refreshes the snapshot while retaining other drafts.
  // A retained path needs a fresh grant from every parent, starting at the provider's roots.
  async function checkDirectories(snapshot: AdminView, inputs: Readonly<Record<string, unknown>>) {
    for (const [id, value] of Object.entries(inputs)) {
      const selection = directories.current.get(pathDraftKey(snapshot, id));
      if (!selection || selection.revision === snapshot.revision || value !== selection.trail.at(-1)) continue;
      let parent: string | undefined;
      const file = snapshot.schema.sections.some(group => group.fields.some(field => field.id === id && field.kind === 'file-picker'));
      for (const [i, path] of selection.trail.entries()) {
        const entries = await host.browseAdminDirectory(slotId, snapshot.revision, id, parent);
        const leaf = file && i === selection.trail.length - 1;
        if (!entries.some(entry => !entry.disabled && entry.value === path && (entry.kind === 'file') === leaf)) {
          throw new Error(leaf ? 'file-unavailable' : 'directory-unavailable');
        }
        parent = path;
      }
      selection.revision = snapshot.revision;
    }
  }

  async function run(perform: (snapshot: AdminView) => Promise<void>, submitted = draft, written = {}) {
    if (!view || operation.current || conflict) return false;
    const token = lifetime.current;
    operation.current = true;
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    try { await perform(view); return token === lifetime.current; }
    catch (error) {
      if (token !== lifetime.current) return false;
      const code = error instanceof Error ? error.message : 'request';
      if (retireSession(error)) return false;
      // Only announce a conflict with the matching snapshot and rebased draft.
      // A failed refresh has no current server values to compare against.
      if (code === 'configuration-changed' || code === 'configuration-unverified') {
        const safe = resetSubmittedSecrets(view, submitted, written);
        const refreshed = await reconcile(view, safe);
        if (token !== lifetime.current) return false;
        if (code === 'configuration-unverified') setError(code);
        else if (refreshed && safe !== submitted) setError('configuration-secrets-changed');
      } else setError(code);
      return false;
    } finally {
      if (token === lifetime.current) { operation.current = false; setBusy(false); }
    }
  }

  async function save(section: UiSchemaSection) {
    const changed = changes(section);
    if (!Object.keys(changed).length) return false;
    const token = lifetime.current;
    return run(async snapshot => {
      await checkDirectories(snapshot, changed);
      if (token !== lifetime.current) return;
      checkPrivateInputs(snapshot, changed);
      const next = await host.saveAdminView(slotId, snapshot.revision, changed);
      if (token !== lifetime.current) return;
      refresh(snapshot, draft, next, false, changed);
      setResult('saved');
    }, draft, changed);
  }

  function cancelAction() {
    if (!cancellation || cancellation.requested) return;
    const attempt = { ...cancellation, requested: true };
    setCancellation(attempt);
    void host.cancelAdminAction(slotId, attempt.revision, attempt.actionId).catch(() => {
      setCancellation(current => current === attempt ? cancellation : current);
    });
  }

  async function act(section: UiSchemaSection, actionId: string, attachment?: string) {
    // The initial section is displayed without an explicit selection. Track
    // its stable identity too, in case the action changes the row order.
    if (section.fields.some(field => actionInput(field.id))) selectSection(section.id);
    const values = Object.fromEntries(section.fields.filter(field => isInputField(field) && isUiFieldVisible(field, draft) && isUiFieldEnabled(field, draft)
      && !view?.asymmetricProtectedFields?.includes(field.id))
      .map(field => [field.id, draft[field.id]]));
    // Keep action-only credentials out of both the form and any conflict draft after submission.
    const secrets = section.fields.filter(field => field.kind === 'secret' && !view?.editableFields?.includes(field.id));
    const retained = secrets.length ? { ...draft, ...Object.fromEntries(secrets.map(field => [field.id, ''])) } : draft;
    const token = lifetime.current;
    const reveal = visibleNow.current ? disclosureRevision.current : undefined;
    await run(async snapshot => {
      if (secrets.length) setDraft(recoverDraft(snapshot, retained));
      await checkDirectories(snapshot, values);
      if (token !== lifetime.current) return;
      checkPrivateInputs(snapshot, values);
      if (section.fields.some(field => field.id === actionId && field.cancellable)) {
        setCancellation({ revision: snapshot.revision, actionId, requested: false });
      }
      const outcome = await host.performAdminAction(slotId, snapshot.revision, actionId,
        attachment === undefined ? values : { ...values, [actionId]: attachment })
        .finally(() => { if (token === lifetime.current) setCancellation(undefined); });
      if (token !== lifetime.current) return;
      if (outcome.outcome === 'completed' && outcome.itemRemoved && !outcome.secret && entry && !entry.account && removed) {
        removed(outcome.message);
        return;
      }
      setResult(outcome.secret && (!visibleNow.current || reveal !== disclosureRevision.current)
        ? { outcome: 'blocked', message: '', messageCode: 'operation.disclosureExpired' }
        : outcome);
      if (outcome.outcome === 'blocked' && outcome.refresh) await reconcile(snapshot, retained);
      else if (outcome.outcome === 'completed' && outcome.refresh !== false) {
        if (outcome.returnToParent && trail.length && !outcome.secret && !snapshot.schema.sections.some(group =>
          group.id !== section.id && modified(group).length)) {
          setSelection(undefined);
          setView(undefined);
          setDraft({});
          setTrail(previous => previous.slice(0, -1));
          return;
        }
        // A successful action consumes its own inputs even when reloading the
        // page fails. Never transfer those edits to a newly inserted row.
        const completed = Object.fromEntries(section.fields.filter(field => Object.hasOwn(snapshot.actionDraftKeys ?? {}, field.id))
          .map(field => [field.id, snapshot.values[field.id]]));
        try {
          const next = await load();
          if (token === lifetime.current) refresh(snapshot, retained, next, false, completed);
        } catch {
          if (token !== lifetime.current) return;
          setDraft(recoverDraft(snapshot, { ...retained, ...completed }));
          setError('refresh-failed');
          setConflict({ locked: [], unavailable: true });
        }
      }
    }, retained);
  }

  const actionInput = (id: string) => Object.hasOwn(view?.actionDraftKeys ?? {}, id);
  const selectedSection = selection?.key ? view?.schema.sections.find(group =>
    group.fields.some(field => view.actionDraftKeys?.[field.id] === selection.key))?.id : selection?.id;
  function selectSection(id?: string) {
    const group = view?.schema.sections.find(group => group.id === id);
    const anchor = group?.fields.find(field => actionInput(field.id));
    setSelection(group && { id: group.id, key: anchor ? view?.actionDraftKeys?.[anchor.id] : undefined });
  }
  const modified = (section: UiSchemaSection) => section.fields.filter(({ id }) =>
    view && (view.editableFields?.includes(id) || actionInput(id)) && different(view.values[id], draft[id]));
  const activeInput = (field: UiSchemaSection['fields'][number]) => isUiFieldVisible(field, draft) && isUiFieldEnabled(field, draft);
  const activeSection = view?.schema.sections.find(group => group.id === selectedSection) ?? view?.schema.sections[0];
  const review = view?.schema.sections.flatMap(group => modified(group).map(field => ({ group, field }))) ?? [];
  const dirty = !!conflict || review.length > 0;
  const showApply = review.some(({ group, field }) => group === activeSection && view?.editableFields?.includes(field.id));
  const applySectionOnly = review.some(({ group }) => group !== activeSection);
  const query = view?.query;
  const inputs = query && view?.schema.sections.find(section => section.id === query.section);
  const editingQuery = inputs?.fields.some(field => different(view?.values[field.id], draft[field.id]));
  function applyQuery(reset = false) {
    if (!inputs || activeSection !== inputs || busy) return;
    const token = lifetime.current;
    void run(async () => {
      const fields = inputs.fields.filter(activeInput);
      if (!reset && fields.some(field => fieldValueError(field, draft[field.id]))) throw Error('invalid-setting');
      const criteria = reset ? undefined : Object.fromEntries(fields.map(field => [field.id, draft[field.id]]));
      const next = await read(criteria);
      if (token !== lifetime.current) return;
      if (!next.query) throw Error('response');
      if (criteria) queries.entries.set(frame, criteria);
      else queries.entries.delete(frame);
      apply(next);
      setSelection({ id: next.query.results });
    });
  }
  // Never replace controls under an input, a confirmation or a draft. The
  // next visible status section reconciles any missed changes in one read.
  const statusSection = view?.live && !activeSection?.fields.some(field => isInputField(field) || field.attachment);
  const live = !entry?.account && !dirty && !editingQuery && !reviewing && !disclosure && statusSection ? view?.live : undefined;
  const liveTopic = foreground ? live?.topic : undefined;
  const refreshSeconds = live?.refreshSeconds;
  const suspendedView = useRef<AdminView | undefined>(undefined);
  useEffect(() => {
    // The socket interest is withdrawn while a confirmation, input or
    // background view is active. Reconcile once if that same snapshot
    // becomes visible again. A successful action already supplied a new one.
    if (liveTopic && view && suspendedView.current === view && !operation.current) invalidateLive();
    suspendedView.current = !liveTopic && view?.live ? view : undefined;
  }, [liveTopic, view, invalidateLive]);
  useEffect(() => {
    if (!liveTopic || !refreshSeconds) return;
    const timer = setInterval(invalidateLive, refreshSeconds * 1000);
    return () => clearInterval(timer);
  }, [liveTopic, refreshSeconds, view?.revision, invalidateLive]);
  useEffect(() => {
    if (!liveTopic || !pending || busy || !view || operation.current) return;
    const token = lifetime.current;
    const timer = setTimeout(() => {
      if (token !== lifetime.current || operation.current) return;
      operation.current = true;
      lastLiveRead.current = Date.now();
      setPending(false);
      setRefreshing(true);
      setBusy(true);
      void load().then(next => {
        if (token !== lifetime.current) return;
        apply(next);
        setError(undefined);
      }, reason => {
        if (token !== lifetime.current) return;
        const code = reason instanceof Error ? reason.message : 'request';
        // The previous grants were retired when the read started. An
        // unsuccessful refresh must never leave actionable stale controls.
        setView(undefined);
        setDraft({});
        setResult(undefined);
        setError(code);
      }).finally(() => {
        if (token === lifetime.current) { operation.current = false; setRefreshing(false); setBusy(false); }
      });
    }, Math.max(250, lastLiveRead.current + 3000 - Date.now()));
    return () => clearTimeout(timer);
  }, [liveTopic, pending, busy, view, currentPage, slotId, host, viewRevision]);
  function saveDocument(value: string) {
    if (!view?.document) return Promise.resolve(false);
    const field = view.document.valueField;
    const proposal = { ...draft, [field]: value };
    const token = lifetime.current;
    setDraft(proposal);
    return run(async snapshot => {
      const next = await host.saveAdminView(slotId, snapshot.revision, { [field]: value });
      if (token !== lifetime.current) return;
      apply(next);
      setResult('saved');
    }, proposal);
  }
  function discard() {
    if (!view || busy) return;
    directories.current.clear();
    setResult(current => current === 'saved' ? undefined : current);
    setConflict(undefined); setError(undefined);
    if (conflict?.unavailable || view.previewActive) {
      setBusy(true);
      retry(current => current + 1);
    }
    else setDraft(view.values);
  }
  function retryLoad() {
    if (busy) return;
    if (!view) { retry(current => current + 1); return; }
    setBusy(true); setError(undefined); setResult(undefined);
    void reconcile(view, draft).finally(() => setBusy(false));
  }
  function navigate(next: readonly UiSchemaOption[]) {
    if (busy || dirty) return;
    const target = next.at(-1);
    if (target && next.length > trail.length) {
      const applied = queries.entries.get(frame);
      if (applied && view?.pages?.some(page => page === target && page.carryQuery === true)) queries.entries.set(target, applied);
      else queries.entries.delete(target);
    }
    dismiss();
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
      reviewing: setReviewing,
      canEdit: (id: string) => !view?.asymmetricProtectedFields?.includes(id) && !!(view?.editableFields?.includes(id) || actionInputs || section === inputs),
      act: view?.canPerformActions ? (id: string, attachment?: string) => act(section, id, attachment) : undefined,
      readImage: view ? (id: string) => guard(host.readAdminImage(slotId, view.revision, id)) : undefined,
      browse: view?.canBrowseDirectories ? (id: string, parent?: string) => guard(host.browseAdminDirectory(slotId, view.revision, id, parent)) : undefined,
      directoryChosen: (id: string, trail: readonly string[]) => {
        if (view) directories.current.set(pathDraftKey(view, id), { revision: view.revision, trail });
      },
      document: (pageId: unknown) => {
        const page = documents.find(entry => entry.value === pageId);
        return page && !dirty ? () => navigate([...trail, page]) : undefined;
      },
    };
  }
  return { view, draft, busy, cancellation, cancelAction, error, result: disclosure ? undefined : result, disclosure, dismiss, suspend, guard,
    saved: notice === 'saved', review, showApply, applySectionOnly,
    liveTopic, invalidateLive, setForeground, refreshing, applyQuery,
    query: inputs && activeSection === inputs ? query : undefined,
    fieldKey: statusSection ? JSON.stringify([slotId, currentPage, activeSection?.id]) : JSON.stringify([view?.revision, activeSection?.id, draftVersion]),
    setValue, changes, save, saveDocument, fieldActions, dirty, trail, pages, currentPage,
    discard, modified, activeInput, actionInput, retryLoad, conflict, selectedSection, selectSection,
    confirmDraft: () => { if (!busy && !conflict?.unavailable) { setConflict(undefined); setError(undefined); } },
    openPage: (option: UiSchemaOption) => navigate([...trail, option]),
    parentPage: () => navigate(trail.slice(0, -1)) };
}

export function adminErrorKey(code: string) {
  switch (code) {
    case 'admin-session-changed':
    case 'forbidden': return 'errors:adminForbidden';
    case 'unauthorized': return 'errors:adminUnauthorized';
    case 'configuration-changed': return 'errors:adminConflict';
    case 'configuration-secrets-changed': return 'errors:adminSecretConflict';
    case 'admin-private-input-expired': return 'admin:privateInputExpired';
    case 'configuration-unverified': return 'errors:adminUnverified';
    case 'refresh-failed': return 'errors:adminRefresh';
    case 'invalid-path-rule': return 'errors:pathRule';
    case 'lyric-permission-required': return 'errors:lyricsPermission';
    case 'invalid-setting': return 'errors:invalidSetting';
    case 'directory-unavailable': return 'errors:directory';
    case 'file-unavailable': return 'errors:fileUnavailable';
    case 'directory-write-failed': return 'errors:directoryWrite';
    default: return 'errors:request';
  }
}

/** Providers save one section at a time. Every step uses the revision returned by the preceding write. */
export function useAdminExit(admin: ReturnType<typeof useLibraryAdmin>, close: () => void, resetSection: () => void) {
  type Destination = 'parent' | 'library' | UiSchemaOption;
  const [leaving, setLeaving] = useState<{ to: Destination; action: 'review' | 'apply' | 'discard' }>();
  const saving = useRef(false);
  const sections = admin.view?.schema.sections.filter(section => admin.modified(section).length) ?? [];
  const canApply = !admin.conflict && sections.length > 0 && sections.every(section =>
    admin.modified(section).every(field => Object.hasOwn(admin.changes(section), field.id)));
  function go(to: Destination) {
    resetSection();
    if (to === 'library') close();
    else if (to === 'parent') admin.parentPage();
    else admin.openPage(to);
  }
  function request(to: Destination) {
    if (admin.busy || leaving) return;
    if (admin.dirty) setLeaving({ to, action: 'review' });
    else go(to);
  }
  useEffect(() => {
    if (!leaving || admin.busy || saving.current) return;
    if (!admin.dirty) { setLeaving(undefined); go(leaving.to); return; }
    if (leaving.action !== 'apply') return;
    if (!canApply || !sections[0]) { setLeaving(undefined); return; }
    saving.current = true;
    void admin.save(sections[0]).then(saved => {
      saving.current = false;
      setLeaving(saved ? { ...leaving } : undefined);
    });
  });
  const deciding = leaving?.action === 'review';
  return {
    active: !!leaving, canApply: deciding && !admin.busy && canApply, deciding,
    stay: () => { if (deciding) setLeaving(undefined); },
    discard: () => {
      if (!leaving || admin.busy || !deciding) return;
      admin.discard();
      setLeaving({ ...leaving, action: 'discard' });
    },
    apply: () => { if (leaving && deciding && canApply && !admin.busy) setLeaving({ ...leaving, action: 'apply' }); },
    back: () => request(admin.trail.length ? 'parent' : 'library'),
    library: () => request('library'),
    open: (option: UiSchemaOption) => request(option),
  };
}
