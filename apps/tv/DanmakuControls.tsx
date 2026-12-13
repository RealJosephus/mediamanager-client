import { danmakuError, initialDanmakuSettings, kinds, modes, readSettings, type DanmakuSettings } from '@mediamanager/app-state/danmaku';
import { RuleFileError } from '@mediamanager/app-state/schema-fields';
import { i18n, type MessageKey } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { pluginInputValues, restoreSchemaValues, schemaInputError, type DanmakuFilterRule, type DanmakuMatch,
  type DanmakuMatches, type SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import { File } from 'expo-file-system';
import { memo, useEffect, useRef, useState, type ComponentRef } from 'react';
import { Modal, Platform, ScrollView, Text, TextInput, TVFocusGuideView, View, type PressableInstance } from 'react-native';
import { Action } from './Action';
import { exportRuleFile, importRuleFile, PluginFields } from './PluginFields';
import type { CommentDisplay } from './DanmakuOverlay';
import { commentFiles, readXml, type CommentMedia } from './danmaku-media';
import { localFingerprint, openComments, providers, type CommentSession } from './danmaku-runtime';

type Panel = 'main' | 'xml' | 'online' | 'connection' | 'filters';
type CommentSource = { kind: 'xml'; file: File | string } | { kind: 'server' }
  | { kind: 'online'; match: DanmakuMatch; values: SourcePluginFieldValues };
const settingsFile = { id: 'filters', kind: 'rule-io', label: 'Comment filters', ruleFormat: 'json' } as const;
function Input({ label, value, change, disabled, numeric = false, url = false, onFocus }: {
  label: string; value: string; change(value: string): void; disabled: boolean; numeric?: boolean; url?: boolean; onFocus?: () => void;
}) {
  // Keep the native URL editor in charge of the text while the video clock
  // renders. A stale controlled value can truncate a burst of remote keys.
  const initial = useRef(value);
  return <View><Text className="text-secondary text-lg">{label}</Text>
    <TextInput className="bg-stage text-ink border-2 border-secondary focus:border-white rounded-lg px-4 py-2 text-xl"
      accessibilityLabel={label} autoCapitalize="none" autoCorrect={false} keyboardType={url ? 'url' : numeric ? 'numeric' : 'default'}
      value={url ? undefined : value} defaultValue={url ? initial.current : undefined}
      editable={!disabled} focusable={!disabled} onChangeText={change} onFocus={onFocus}
      onEndEditing={url ? event => change(event.nativeEvent.text) : undefined}
      onSubmitEditing={url ? event => change(event.nativeEvent.text) : undefined} /></View>;
}

export const DanmakuControls = memo(function DanmakuControls({ media, duration, show, onOpen, interact, rendererError }: {
  media: CommentMedia; duration: number; show(display: CommentDisplay | undefined): void; onOpen(open: boolean): void;
  interact(): void; rendererError: boolean;
}) {
  const t = useMessages(), locale = i18n.resolvedLanguage ?? 'en-US';
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [panel, setPanel] = useState<Panel>(), [enabled, enable] = useState(false);
  const [presentation, setPresentation] = useState(0);
  const [returning, setReturning] = useState<Panel>();
  const [provider, setProvider] = useState(providers[0]);
  const schema = provider?.manifest.uiSchema;
  const [fields, setFields] = useState<SourcePluginFieldValues>({});
  const [query, setQuery] = useState(media.fingerprint.title), [episode, setEpisode] = useState(String(media.fingerprint.episodeNumber ?? ''));
  const [matches, setMatches] = useState<readonly DanmakuMatch[]>(), [page, setPage] = useState(0);
  const [selected, setSelected] = useState<string>(), [files, setFiles] = useState<File[]>([]), [address, setAddress] = useState('');
  const [settings, setSettings] = useState(initialDanmakuSettings);
  const [offsetDraft, setOffsetDraft] = useState<string>(), [fileNotice, setFileNotice] = useState('');
  const [ruleKind, setRuleKind] = useState<DanmakuFilterRule['kind']>('keyword'), [pattern, setPattern] = useState('');
  const [count, setCount] = useState<number>(), [busy, setBusy] = useState(false), [error, setError] = useState<MessageKey>();
  const client = useRef<CommentSession | undefined>(undefined), lifetime = useRef<AbortController | undefined>(undefined);
  const fileTransfer = useRef<AbortController | undefined>(undefined);
  const locked = useRef(false), revision = useRef(0);
  const lastSource = useRef<{ provider: typeof provider; media: CommentMedia; source: CommentSource } | undefined>(undefined);
  const currentSettings = useRef(settings);
  const trigger = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
  const parentAction = useRef<PressableInstance & { requestTVFocus?(): void }>(null);

  function display(session: CommentSession, n: number, offset: number) {
    setCount(n); show(n ? { session, revision: ++revision.current, offset } : undefined);
  }
  useEffect(() => {
    setCount(undefined); setMatches(undefined); setSelected(undefined); setError(undefined);
    setFields({}); setFiles([]); setOffsetDraft(undefined); setFileNotice('');
    if (!enabled || !provider) return;
    const lifetimeController = new AbortController();
    lifetime.current = lifetimeController;
    const { signal } = lifetimeController;
    locked.current = true; setBusy(true);
    async function initialize() {
      const session = await openComments(provider!, media.scope, locale);
      if (signal.aborted) { session.close(); return; }
      client.current = session;
      const saved = await session.storage.get('connection');
      if (signal.aborted) return;
      let values: unknown;
      try { values = JSON.parse(saved ?? '{}'); } catch { /* Use schema defaults for damaged saved settings. */ }
      setFields(restoreSchemaValues(schema, values));
      const local = media.localUri ? commentFiles(media.localUri) : [];
      setFiles(local);
      const last = lastSource.current;
      if (last && last.provider === provider && last.media === media) await load(session, signal, last.source);
      else if (local.length === 1) await load(session, signal, { kind: 'xml', file: local[0]! });
    }
    void initialize().catch(reason => { if (!signal.aborted) setError(danmakuError(reason)); }).finally(() => {
      if (!signal.aborted) { locked.current = false; setBusy(false); }
    });
    return () => {
      lifetimeController.abort(); lifetime.current = undefined;
      fileTransfer.current?.abort();
      client.current?.close(); client.current = undefined; locked.current = false;
      show(undefined); setBusy(false);
    };
  }, [enabled, provider, schema, media, locale, show]);
  useEffect(() => () => onOpen(false), [onOpen]);
  useEffect(() => () => fileTransfer.current?.abort(), [panel]);
  function close() {
    setReturning(undefined); setPanel(undefined); onOpen(false); interact();
    requestAnimationFrame(() => trigger.current?.requestTVFocus?.());
  }
  // A tvOS modal has its own controller, outside the React root used by requestTVFocus.
  // Give UIKit a single initial focus candidate until it has restored the launching row.
  const restoring = Platform.OS === 'ios' && !!returning;
  function menuLink(next: Panel) {
    const preferred = returning === next;
    return { ref: preferred ? parentAction : undefined, preferred, focusable: !restoring || preferred,
      onFocus: restoring && preferred ? () => setReturning(undefined) : undefined, press() {
      setReturning(undefined);
      setPanel(next);
    } };
  }
  function goBack(dismissed: boolean) {
    if (!panel || panel === 'main') { close(); return; }
    // tvOS Fabric dismisses the native controller before delivering the Menu
    // event. Present the parent in a fresh controller and keep the session alive.
    if (dismissed && Platform.OS === 'ios') setPresentation(value => value + 1);
    setReturning(panel);
    setPanel(panel === 'connection' ? 'online' : 'main');
  }
  function run(action: (session: CommentSession, signal: AbortSignal) => Promise<void>) {
    const session = client.current, signal = lifetime.current?.signal;
    if (!session || !signal || locked.current) return;
    locked.current = true; setBusy(true); setError(undefined);
    void action(session, signal).catch(reason => {
      if (signal.aborted) return;
      if (reason instanceof RuleFileError) setFileNotice(reason.message);
      else setError(danmakuError(reason));
    }).finally(() => {
      if (!signal.aborted) { locked.current = false; setBusy(false); }
    });
  }
  function resetMatches() { setMatches(undefined); setPage(0); setSelected(undefined); }
  async function load(session: CommentSession, signal: AbortSignal, source: CommentSource) {
    if (signal.aborted) return;
    let xml: string | undefined;
    if (source.kind === 'xml') xml = await readXml(source.file, signal);
    if (source.kind === 'server') {
      if (!media.readSidecar) throw new Error('unsupported');
      xml = await media.readSidecar(signal);
    }
    if (signal.aborted) return;
    const prefs = currentSettings.current;
    const match = source.kind === 'online' ? source.match : undefined;
    const n = await session.call<number>('load', { ...media.fingerprint, durationSeconds: duration || media.fingerprint.durationSeconds,
      sidecarXmlText: xml }, source.kind === 'online' ? source.values : {}, match, prefs.rules);
    if (signal.aborted) return;
    lastSource.current = { media, provider, source };
    setSelected(match?.id); display(session, n, prefs.offset);
  }
  function find(method: 'search' | 'match') {
    run(async (session, signal) => {
      resetMatches();
      const values = pluginInputValues(schema, fields);
      const file = method === 'match' && media.localUri ? await localFingerprint(media.localUri) : undefined;
      if (signal.aborted) return;
      const result = await session.call<DanmakuMatches>('find', { ...media.fingerprint, ...file, title: query.trim(),
        durationSeconds: duration || media.fingerprint.durationSeconds, episodeNumber: episode ? Number(episode) : undefined }, values, method);
      if (signal.aborted) return;
      await session.storage.set('connection', JSON.stringify(values));
      if (signal.aborted) return;
      setMatches(result.matches);
      if (result.exact && result.matches.length === 1) await load(session, signal, { kind: 'online', match: result.matches[0]!, values });
    });
  }
  async function applySettings(session: CommentSession, signal: AbortSignal, next: DanmakuSettings) {
    const n = await session.call<number>('filter', next.rules);
    if (signal.aborted) return;
    currentSettings.current = next; setSettings(next); setOffsetDraft(undefined);
    if (count !== undefined) display(session, n, next.offset);
  }
  function filters(rules: DanmakuSettings['rules']) {
    let next: DanmakuSettings;
    try { next = readSettings({ ...settings, rules }); }
    catch { setError('danmaku:invalidFilter'); return; }
    run((session, signal) => applySettings(session, signal, next));
  }
  function transferSettings(importing: boolean) {
    if (!provider) return;
    const scope = provider.manifest.id + '/' + media.scope;
    run(async (session, lifetimeSignal) => {
      const operation = new AbortController();
      fileTransfer.current = operation;
      const { signal } = operation;
      setFileNotice('');
      try {
        if (importing) {
          const text = await importRuleFile(scope, settingsFile, signal);
          if (text === undefined || signal.aborted) return;
          let next;
          try { next = readSettings(JSON.parse(text)); } catch { throw new Error('filter'); }
          await applySettings(session, lifetimeSignal, next);
          if (!signal.aborted) setFileNotice('Rules imported.');
        } else {
          const notice = await exportRuleFile(scope, settingsFile, JSON.stringify(settings, null, 2), signal);
          if (!signal.aborted) setFileNotice(notice ?? '');
        }
      } finally { if (fileTransfer.current === operation) fileTransfer.current = undefined; }
    });
  }
  function delay(offset: number) {
    if (!Number.isFinite(offset)) return;
    const next = { ...currentSettings.current, offset };
    currentSettings.current = next; setSettings(next);
    if (count && client.current) show({ session: client.current, revision: revision.current, offset });
  }
  const unavailable = busy || !client.current;
  const fieldError = schemaInputError(schema, fields);
  const lookupDisabled = unavailable || !!fieldError || !query.trim() || (!!episode && !/^[1-9]\d*$/.test(episode));
  if (!providers.length) return null;
  return <>
    <Action ref={trigger} overlay label={t('danmaku:title')} onFocus={interact} press={() => { interact(); onOpen(true); setPanel('main'); }} />
    <Modal key={presentation} visible={!!panel} transparent onRequestClose={() => goBack(true)}
      onShow={() => parentAction.current?.requestTVFocus?.()}
      onDismiss={() => { if (!panel) trigger.current?.requestTVFocus?.(); }}>
      <View className="flex-1 items-end bg-black/60">
        <View className="h-full w-2/3 bg-canvas p-6 gap-3">
          {/* Fabric creates the native focus guide on mount. Toggling autoFocus later
              can make the header itself selectable and strand the remote above the list. */}
          <TVFocusGuideView autoFocus focusable={!restoring} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text className="text-ink text-xl" accessibilityRole="header">{t(panel === 'xml' ? 'danmaku:commentFile' : panel === 'online'
              ? 'danmaku:online' : panel === 'connection' ? 'danmaku:connection' : panel === 'filters' ? 'danmaku:filter' : 'danmaku:title')}</Text>
            <Action focusable={!restoring} preferred={!returning} label={t('common:close')} press={close} />
          </TVFocusGuideView>
          <ScrollView key={panel} ref={scroll} contentContainerStyle={{ gap: 8, padding: 3 }}>
            {panel === 'main' && <>
              <Action focusable={!restoring} toggle label={t('danmaku:enable')} checked={enabled} press={() => enable(!enabled)} />
              {enabled && <>
                {providers.length > 1 && providers.map(p => <Action focusable={!restoring} key={p.manifest.id} label={p.manifest.name}
                  checked={p === provider} press={() => setProvider(p)} />)}
                <Action {...menuLink('xml')} label={t('danmaku:openXml')} />
                {media.readSidecar && <Action focusable={!restoring} label={t('danmaku:sidecar')} disabled={unavailable}
                  press={() => run((s, signal) => load(s, signal, { kind: 'server' }))} />}
                <Action {...menuLink('online')} label={t('danmaku:online')} />
                <Action {...menuLink('filters')} label={t('danmaku:filter')} />
              </>}
            </>}
            {panel === 'xml' && <>
              {files.map(file => <Action key={file.uri} label={file.name} disabled={unavailable}
                press={() => run((s, signal) => load(s, signal, { kind: 'xml', file }))} />)}
              {Platform.OS === 'android' && <Action label={t('danmaku:chooseFile')} disabled={unavailable} press={() => run(async (s, signal) => {
                const pick = await File.pickFileAsync({ mimeTypes: ['text/xml', 'application/xml', 'text/plain'] });
                if (!pick.canceled) await load(s, signal, { kind: 'xml', file: pick.result });
              })} />}
              <Input url label={t('danmaku:xmlAddress')} value={address} change={setAddress} disabled={busy} />
              <Action label={t('danmaku:loadAddress')} disabled={unavailable || !address.trim()}
                press={() => run((s, signal) => load(s, signal, { kind: 'xml', file: address.trim() }))} />
            </>}
            {panel === 'connection' && <>
              {schema && <PluginFields key={provider!.manifest.id} schema={schema} values={fields} locale={locale} scope={provider!.manifest.id + '/' + media.scope}
                busy={unavailable} change={(id, value) => { setFields(prev => ({ ...prev, [id]: value })); resetMatches(); }} />}
              {!unavailable && fieldError && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{fieldError}</Text>}
              <Action label={t('danmaku:online')} press={() => goBack(false)} />
            </>}
            {panel === 'online' && <>
              {schema && <Action {...menuLink('connection')} label={t('danmaku:connection')} />}
              {!unavailable && fieldError && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{fieldError}</Text>}
              <Input label={t('danmaku:searchTitle')} value={query} disabled={busy || restoring} change={v => { setQuery(v); resetMatches(); }} />
              <Input label={t('danmaku:episode')} value={episode} numeric disabled={busy || restoring} change={v => { setEpisode(v); resetMatches(); }} />
              <Action focusable={!restoring} label={t(media.localUri ? 'danmaku:match' : 'danmaku:matchDetails')} disabled={lookupDisabled} press={() => find('match')} />
              <Action focusable={!restoring} label={t('danmaku:search')} disabled={lookupDisabled} press={() => find('search')} />
              {matches?.slice(page, page + 12).map(match => <Action focusable={!restoring} label={match.label} key={match.id} disabled={unavailable}
                checked={match.id === selected} press={() => run((s, signal) => load(s, signal, {
                  kind: 'online', match, values: pluginInputValues(schema, fields),
                }))} />)}
              {page > 0 && <Action focusable={!restoring} label={t('danmaku:previousMatches')} press={() => setPage(page - 12)} />}
              {matches && page + 12 < matches.length && <Action focusable={!restoring} label={t('danmaku:moreMatches')} press={() => setPage(page + 12)} />}
              {matches?.length === 0 && <Text className="text-ink text-lg">{t('danmaku:noMatches')}</Text>}
            </>}
            {panel === 'filters' && <>
              <View className="flex-row flex-wrap gap-2">
                <Action label={t('danmaku:import')} disabled={unavailable} press={() => transferSettings(true)} />
                <Action label={t('danmaku:export')} disabled={unavailable} press={() => transferSettings(false)} />
              </View>
              {!!fileNotice && <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{fileNotice}</Text>}
              {/* Android focus search skips the partly clipped import/export row above the editor. */}
              <Input onFocus={() => { if (Platform.OS === 'android') scroll.current?.scrollTo({ y: 0, animated: false }); }}
                label={t('danmaku:delay')} value={offsetDraft ?? settings.offset.toFixed(1)} numeric disabled={busy}
                change={text => { setOffsetDraft(text); if (text.trim()) delay(Number(text)); }} />
              <View className="flex-row gap-2">
                <Action label={t('danmaku:earlier')} disabled={unavailable} press={() => { setOffsetDraft(undefined); delay(Math.round(settings.offset * 10 - 5) / 10); }} />
                <Action label={t('danmaku:later')} disabled={unavailable} press={() => { setOffsetDraft(undefined); delay(Math.round(settings.offset * 10 + 5) / 10); }} />
              </View>
              <Text className="text-ink text-lg">{t('danmaku:filterBy')}</Text>
              <View className="flex-row flex-wrap gap-2">{kinds.map(kind => <Action key={kind} label={t(`danmaku:${kind}`)}
                checked={ruleKind === kind} press={() => { setRuleKind(kind); setPattern(kind === 'mode' ? 'scroll' : ''); }} />)}</View>
              {ruleKind === 'mode' ? <View className="flex-row gap-2">{modes.map(mode => <Action key={mode} label={t(`danmaku:${mode}`)}
                checked={pattern === mode} press={() => setPattern(mode)} />)}</View>
                : <Input label={t('danmaku:pattern')} value={pattern} change={setPattern} disabled={busy} numeric={ruleKind === 'below-level'} />}
              <Action label={t('danmaku:addRule')} disabled={unavailable || !pattern.trim()} press={() =>
                filters([...settings.rules, { id: '', kind: ruleKind, pattern, enabled: true }])} />
              {settings.rules.map(rule => <View key={rule.id} className="flex-row flex-wrap gap-2">
                <Action toggle checked={rule.enabled} disabled={unavailable} label={t(`danmaku:${rule.kind}`) + ' · ' + rule.pattern}
                  press={() => filters(settings.rules.map(r => r === rule ? { ...r, enabled: !r.enabled } : r))} />
                <Action label={t('danmaku:removeRule')} disabled={unavailable} press={() => filters(settings.rules.filter(r => r !== rule))} />
              </View>)}
            </>}
          </ScrollView>
          {busy ? <Text className="text-ink text-lg">{t('danmaku:loading')}</Text> : count !== undefined &&
            <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{t('danmaku:loaded', { count })}</Text>}
          {(error || rendererError) && <Text accessibilityRole="alert" className="text-ink text-lg">{t(error ?? 'danmaku:rendererError')}</Text>}
        </View>
      </View>
    </Modal>
  </>;
});
