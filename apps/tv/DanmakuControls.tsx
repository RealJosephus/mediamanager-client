import { schemaError } from '@mediamanager/app-state/schema-fields';
import { pluginLabel } from '@mediamanager/i18n';
import { message as localText } from '@mediamanager/i18n';
import { commentDefaults, commentOptions, commentPreferenceKey, commentWrites, danmakuError, delayLimit, initialDanmakuSettings,
  InvalidRule, InvalidRuleFile, kinds, layoutKeys, layoutLabel, modes, previewRules, readSettings, restoreComments, ruleFile, stepOffset, validOffset,
  type CommentLayout, type DanmakuSettings } from '@mediamanager/app-state/danmaku';
import { RuleFileError } from '@mediamanager/app-state/schema-fields';
import { i18n, type MessageKey } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { pluginInputValues, restoreSchemaValues, type DanmakuFilterRule, type DanmakuFingerprint, type DanmakuMatch,
  type DanmakuMatches, type SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import { File } from 'expo-file-system';
import { memo, useEffect, useRef, useState } from 'react';
import { Text } from './LocalizedText';
import { Platform, ScrollView, TextInput, TVFocusGuideView, View } from 'react-native';
import { Modal, type FocusButton } from './LocalizedModal';
import { Action, PanelHeading, actionListContent, focusBounds, useFocusTarget } from './Action';
import { PlaybackDelay } from './PlaybackDelay';
import { playerPanels } from '@mediamanager/app-state/player-controls';
import { canExportRules, canImportRules, exportRuleFile, importRuleFile, PluginFields } from './PluginFields';
import type { CommentDisplay } from './DanmakuOverlay';
import { commentFiles, readXml, type CommentMedia } from './danmaku-media';
import { localFingerprint, openComments, providers as installed, type CommentSession } from './danmaku-runtime';
import { playbackPlugins } from './playback-plugins';

type Panel = 'main' | 'xml' | 'online' | 'connection' | 'filters' | 'appearance';
type CommentSource = { kind: 'xml'; file: File | string } | { kind: 'server'; reference?: string }
  | { kind: 'online'; match: DanmakuMatch; values: SourcePluginFieldValues }
  | { kind: 'direct'; fingerprint: DanmakuFingerprint; values: SourcePluginFieldValues };
const settingsFile = { id: 'filters', kind: 'rule-io', label: localText('danmaku:filter'), ruleFormat: 'json' } as const;
function Input({ label, value, change, disabled, numeric = false, url = false }: {
  label: string; value: string; change(value: string): void; disabled: boolean; numeric?: boolean; url?: boolean;
}) {
  // Keep the native URL editor in charge of the text while the video clock
  // renders. A stale controlled value can truncate a burst of remote keys.
  const initial = useRef(value);
  return <View><Text className="text-secondary text-lg">{label}</Text>
    <TextInput className="bg-stage text-ink border-2 border-secondary focus:border-white rounded-lg px-4 py-2 text-xl"
      accessibilityLabel={label} autoCapitalize="none" autoCorrect={false} keyboardType={url ? 'url' : numeric ? 'numeric' : 'default'}
      value={url ? undefined : value} defaultValue={url ? initial.current : undefined}
      editable={!disabled} focusable={!disabled} onChangeText={change}
      onEndEditing={url ? event => change(event.nativeEvent.text) : undefined}
      onSubmitEditing={url ? event => change(event.nativeEvent.text) : undefined} /></View>;
}

export const DanmakuControls = memo(function DanmakuControls({ media, duration, show, onOpen, interact, rendererError, maskUnavailable, allowed }: {
  allowed: ReadonlySet<string>;
  media: CommentMedia; duration: number; show(display: CommentDisplay | undefined): void; onOpen(open: boolean): void;
  interact(): void; rendererError: boolean; maskUnavailable?: boolean;
}) {
  const t = useMessages(), locale = i18n.resolvedLanguage ?? 'en-US';
  const [headerTarget, attachHeader] = useFocusTarget();
  const [panel, setPanel] = useState<Panel>(), [enabled, enable] = useState(false);
  const [presentation, setPresentation] = useState(0);
  const [returning, setReturning] = useState<Panel>();
  const providers = installed.filter(item => allowed.has(item.manifest.id));
  const [provider, setProvider] = useState(providers.length === 1 ? providers[0] : undefined);
  const selection = useRef(0);
  const schema = provider?.manifest.uiSchema;
  const [fields, setFields] = useState<SourcePluginFieldValues>({});
  const [query, setQuery] = useState(media.fingerprint.title), [episode, setEpisode] = useState(String(media.fingerprint.episodeNumber ?? ''));
  const [matches, setMatches] = useState<readonly DanmakuMatch[]>(), [page, setPage] = useState(0);
  const [selected, setSelected] = useState<string>(), [files, setFiles] = useState<File[]>([]), [address, setAddress] = useState('');
  const [settings, setSettings] = useState(initialDanmakuSettings);
  const [writes] = useState(commentWrites);
  const [saveError, setSaveError] = useState(false);
  const [preview, setPreview] = useState<DanmakuSettings>();
  const layout = settings.layout ?? commentDefaults;
  const [offsetDraft, setOffsetDraft] = useState<string>(), [fileNotice, setFileNotice] = useState('');
  const [ruleKind, setRuleKind] = useState<DanmakuFilterRule['kind']>('keyword'), [pattern, setPattern] = useState('');
  const [count, setCount] = useState<number>(), [busy, setBusy] = useState(false), [error, setError] = useState<MessageKey>();
  const client = useRef<CommentSession | undefined>(undefined), lifetime = useRef<AbortController | undefined>(undefined);
  const fileTransfer = useRef<AbortController | undefined>(undefined);
  const locked = useRef(false), revision = useRef(0);
  const lastSource = useRef<{ provider: typeof provider; media: CommentMedia; source: CommentSource } | undefined>(undefined);
  const currentSettings = useRef(settings);
  const trigger = useRef<FocusButton>(null);
  const parentAction = useRef<FocusButton>(null);

  useEffect(() => () => { selection.current++; }, []);
  function chooseProvider(next: typeof installed[number]) {
    if (busy || enabled && provider === next) return;
    const request = ++selection.current;
    setBusy(true); setError(undefined);
    void playbackPlugins.activate('danmaku', next.manifest.id).then(() => {
      if (request !== selection.current) return;
      setProvider(next);
      enable(true);
    }, reason => {
      if (request === selection.current) { setBusy(false); setError(danmakuError(reason)); }
    });
  }

  function publish(session: CommentSession, prefs: DanmakuSettings) {
    show({ session, revision: revision.current, settings: prefs, toggleMask(key) {
      if (client.current !== session || locked.current) return;
      const current = currentSettings.current;
      const next = { ...current, [key]: current[key] === false };
      save(session, next);
      publish(session, next);
    } });
  }
  function display(session: CommentSession, n: number, prefs: DanmakuSettings) {
    setCount(n);
    if (!n) return show(undefined);
    revision.current++;
    publish(session, prefs);
  }
  function save(session: CommentSession, next: DanmakuSettings) {
    currentSettings.current = next; setSettings(next);
    writes.save(next, data => session.storage.set(commentPreferenceKey, data),
      ok => { if (client.current === session) setSaveError(!ok); });
  }
  useEffect(() => {
    setCount(undefined); setMatches(undefined); setSelected(undefined); setError(undefined);
    setPreview(undefined); setSaveError(false);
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
      await writes.flush();
      if (signal.aborted) return;
      const [saved, previous] = await Promise.all([session.storage.get('connection'),
        session.storage.get(commentPreferenceKey).catch(() => { if (!signal.aborted) setSaveError(true); return null; })]);
      if (signal.aborted) return;
      currentSettings.current = restoreComments(previous);
      setSettings(currentSettings.current);
      let values: unknown;
      try { values = JSON.parse(saved ?? '{}'); } catch { /* Use schema defaults for damaged saved settings. */ }
      setFields(restoreSchemaValues(schema, values));
      const local = media.localUri ? commentFiles(media.localUri) : [];
      setFiles(local);
      const last = lastSource.current;
      if (last && last.provider === provider && last.media === media) await load(session, signal, last.source);
      else if (local.length === 1) await load(session, signal, { kind: 'xml', file: local[0]! });
      else if (media.readSidecar && media.serverFiles?.length === 1)
        await load(session, signal, { kind: 'server', reference: media.serverFiles[0]!.id });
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
    setPreview(undefined); setReturning(undefined); setPanel(undefined); onOpen(false); interact();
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
    setPreview(undefined); setReturning(panel);
    setPanel(panel === 'connection' ? 'online' : 'main');
  }
  function run(action: (session: CommentSession, signal: AbortSignal) => Promise<void>) {
    const session = client.current, signal = lifetime.current?.signal;
    if (!session || !signal || locked.current) return;
    locked.current = true; setBusy(true); setError(undefined);
    void action(session, signal).catch(reason => {
      if (signal.aborted) return;
      if (reason instanceof RuleFileError) setFileNotice(reason.message);
      else if (reason instanceof InvalidRuleFile) setFileNotice(t('danmaku:invalidFileLine', { number: reason.line }));
      else if (reason instanceof InvalidRule) setFileNotice(t('danmaku:invalidRule', { number: reason.number }));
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
      xml = await media.readSidecar(signal, source.reference);
    }
    if (signal.aborted) return;
    const prefs = currentSettings.current;
    const match = source.kind === 'online' ? source.match : undefined;
    const fingerprint = source.kind === 'direct' ? source.fingerprint : media.fingerprint;
    const n = await session.call<number>('load', { ...fingerprint, durationSeconds: duration || fingerprint.durationSeconds,
      sidecarXmlText: xml }, 'values' in source ? source.values : {}, match, prefs.rules, prefs.layout);
    if (signal.aborted) return;
    lastSource.current = { media, provider, source };
    setSelected(match?.id); display(session, n, prefs);
  }
  function find(method: 'search' | 'match') {
    run(async (session, signal) => {
      resetMatches();
      if (/^[a-z][\w+.-]*:\/\//i.test(query.trim())) throw Error('query');
      const values = pluginInputValues(schema, fields);
      const file = method === 'match' && media.localUri ? await localFingerprint(media.localUri) : undefined;
      if (signal.aborted) return;
      const fingerprint = { ...media.fingerprint, ...file, title: query.trim(),
        durationSeconds: duration || media.fingerprint.durationSeconds, episodeNumber: episode ? Number(episode) : undefined };
      if (!session.canFindMatches) {
        await load(session, signal, { kind: 'direct', fingerprint, values });
        if (!signal.aborted) await session.storage.set('connection', JSON.stringify(values));
        return;
      }
      const result = await session.call<DanmakuMatches>('find', fingerprint, values, method);
      if (signal.aborted) return;
      await session.storage.set('connection', JSON.stringify(values));
      if (signal.aborted) return;
      setMatches(result.matches);
      if (result.exact && result.matches.length === 1) await load(session, signal, { kind: 'online', match: result.matches[0]!, values });
    });
  }
  async function applySettings(session: CommentSession, signal: AbortSignal, next: DanmakuSettings) {
    const n = await session.call<number>('filter', next.rules, next.layout);
    if (signal.aborted) return;
    save(session, next); setOffsetDraft(undefined);
    if (count !== undefined) display(session, n, next);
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
    setPreview(undefined);
    run(async () => {
      const operation = new AbortController();
      fileTransfer.current = operation;
      const { signal } = operation;
      setFileNotice('');
      try {
        if (importing) {
          const text = await importRuleFile(scope, settingsFile, signal);
          if (text === undefined || signal.aborted) return;
          setPreview(previewRules(text, settings.layout));
        } else {
          const notice = await exportRuleFile(scope, settingsFile, ruleFile(settings), signal);
          if (!signal.aborted) setFileNotice(notice ?? '');
        }
      } finally { if (fileTransfer.current === operation) fileTransfer.current = undefined; }
    });
  }
  function setDelay(offset: number, draft?: string) {
    setOffsetDraft(draft);
    if (draft?.trim() === '' || !validOffset(offset) || !client.current) return;
    const next = { ...currentSettings.current, offset };
    save(client.current, next);
    if (count) publish(client.current, next);
  }
  function changeLayout(patch: Partial<CommentLayout>) {
    run((session, signal) => applySettings(session, signal, { ...settings, layout: { ...layout, ...patch } }));
  }
  const unavailable = busy || !client.current;
  const fieldError = schemaError(schema, fields);
  const lookupDisabled = unavailable || !!fieldError || !query.trim() || (!!episode && !/^[1-9]\d*$/.test(episode));
  if (!providers.length) return null;
  return <>
    <Action ref={trigger} overlay iconOnly icon={playerPanels.comments.icon} primary={enabled}
      label={t(playerPanels.comments.label)} onFocus={interact} press={() => { interact(); onOpen(true); setPanel('main'); }} />
    <Modal key={presentation} visible={!!panel} transparent onRequestClose={() => goBack(true)}
      onShow={() => parentAction.current?.requestTVFocus?.()} returnFocus={trigger}>
      <View className="flex-1 items-end bg-black/60">
        <View className="h-full w-2/3 bg-canvas p-6 gap-3">
          {/* Fabric creates the native focus guide on mount. Toggling autoFocus later
              can make the header itself selectable and strand the remote above the list. */}
          <TVFocusGuideView autoFocus focusable={!restoring} style={focusBounds}>
            <PanelHeading ref={panel === 'filters' || panel === 'main' ? attachHeader : undefined} overlay focusable={!restoring} preferred={!returning} nested={panel !== 'main'} close={() => goBack(false)}
              title={t(panel === 'xml' ? 'danmaku:commentFile' : panel === 'online' ? 'danmaku:online' : panel === 'connection'
                ? 'danmaku:connection' : panel === 'filters' ? 'danmaku:filter' : panel === 'appearance' ? 'danmaku:appearance' : 'danmaku:title')} />
          </TVFocusGuideView>
          <ScrollView key={panel} contentContainerStyle={actionListContent}>
            {panel === 'main' && <>
              <Action focusable={!restoring} toggle label={t('danmaku:enable')} description={provider && pluginLabel(provider.manifest)}
                checked={enabled} disabled={!provider || !enabled && busy}
                press={() => {
                  if (enabled) { selection.current++; enable(false); setBusy(false); }
                  else if (provider) chooseProvider(provider);
                }}
                nextFocusUp={Platform.OS === 'android' ? headerTarget : undefined} />
              {providers.length > 1 && providers.map(p => <Action focusable={!restoring} key={p.manifest.id} label={pluginLabel(p.manifest)}
                disabled={busy} checked={enabled && p === provider} press={() => chooseProvider(p)} />)}
              {enabled && provider && <>
                <Action {...menuLink('xml')} label={t('danmaku:openXml')} />
                {media.readSidecar && (media.serverFiles?.length ?? 0) <= 1 &&
                  <Action focusable={!restoring} label={t('danmaku:sidecar')} disabled={unavailable}
                    press={() => run((s, signal) => load(s, signal, { kind: 'server', reference: media.serverFiles?.[0]?.id }))} />}
                <Action {...menuLink('online')} label={t('danmaku:online')} />
                <Action {...menuLink('filters')} label={t('danmaku:filter')} />
                <Action {...menuLink('appearance')} label={t('danmaku:appearance')} />
                {maskUnavailable && <Text className="text-secondary text-lg">{t('danmaku:maskUnavailable')}</Text>}
              </>}
            </>}
            {panel === 'xml' && <>
              {media.readSidecar && media.serverFiles?.map(entry => <Action key={entry.id} label={entry.name} disabled={unavailable}
                press={() => run((s, signal) => load(s, signal, { kind: 'server', reference: entry.id }))} />)}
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
            </>}
            {panel === 'online' && <>
              {schema && <Action {...menuLink('connection')} label={t('danmaku:connection')} />}
              {!unavailable && fieldError && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{fieldError}</Text>}
              <Input label={t('danmaku:searchTitle')} value={query} disabled={busy || restoring} change={v => { setQuery(v); resetMatches(); }} />
              <Input label={t('danmaku:episode')} value={episode} numeric disabled={busy || restoring} change={v => { setEpisode(v); resetMatches(); }} />
              <Action focusable={!restoring} label={t(media.localUri ? 'danmaku:match' : 'danmaku:matchDetails')} disabled={lookupDisabled} press={() => find('match')} />
              {client.current?.canFindMatches && <Action focusable={!restoring} label={t('danmaku:search')}
                disabled={lookupDisabled} press={() => find('search')} />}
              {matches?.slice(page, page + 12).map(match => <Action focusable={!restoring} label={match.label} key={match.id} disabled={unavailable}
                checked={match.id === selected} press={() => run((s, signal) => load(s, signal, {
                  kind: 'online', match, values: pluginInputValues(schema, fields),
                }))} />)}
              {page > 0 && <Action focusable={!restoring} label={t('danmaku:previousMatches')} press={() => setPage(page - 12)} />}
              {matches && page + 12 < matches.length && <Action focusable={!restoring} label={t('danmaku:moreMatches')} press={() => setPage(page + 12)} />}
              {matches?.length === 0 && <Text className="text-ink text-lg">{t('danmaku:noMatches')}</Text>}
            </>}
            {panel === 'appearance' && layoutKeys.map(key => <View key={key} className="gap-2">
              <Text className="text-ink text-lg">{t(`danmaku:${key}`)}</Text>
              <View className="flex-row flex-wrap gap-2">{commentOptions[key].map(value =>
                <Action key={value} label={layoutLabel(key, value)} checked={layout[key] === value}
                  accessibilityLabel={t(`danmaku:${key}`) + ' ' + layoutLabel(key, value)} disabled={!client.current || (unavailable && !count)}
                  press={() => changeLayout({ [key]: value })} />)}</View>
            </View>)}
            {panel === 'filters' && <>
              <PlaybackDelay label={t('danmaku:delay')} value={offsetDraft ?? settings.offset.toFixed(1)}
                disabled={unavailable} nextFocusUp={Platform.OS === 'android' ? headerTarget : undefined}
                change={text => setDelay(Number(text), text)}
                blur={() => setOffsetDraft(undefined)} reset={() => setDelay(0)}
                decrease={{ label: t('vr:seconds', { value: '−0.5' }), accessibilityLabel: t('danmaku:earlier'),
                  press: settings.offset <= -delayLimit ? undefined : () => setDelay(stepOffset(settings.offset, -.5)) }}
                increase={{ label: t('vr:seconds', { value: '+0.5' }), accessibilityLabel: t('danmaku:later'),
                  press: settings.offset >= delayLimit ? undefined : () => setDelay(stepOffset(settings.offset, .5)) }}
                error={offsetDraft !== undefined && (!offsetDraft.trim() || !validOffset(Number(offsetDraft)))
                  ? t('danmaku:invalidOffset') : undefined} />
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
              {(canImportRules || canExportRules) && <View className="flex-row flex-wrap gap-2">
                {canImportRules && <Action label={t('danmaku:import')} disabled={unavailable} press={() => transferSettings(true)} />}
                {canExportRules && <Action label={t('danmaku:export')} disabled={unavailable} press={() => transferSettings(false)} />}
              </View>}
              {preview && <View className="gap-2">
                <Text accessibilityLiveRegion="polite" className="text-ink text-lg">
                  {t('danmaku:preview', { count: preview.rules.length, offset: preview.offset })}
                </Text>
                <View className="flex-row flex-wrap gap-2">
                  <Action label={t('common:cancel')} disabled={unavailable} press={() => setPreview(undefined)} />
                  <Action label={t('danmaku:applyImport')} primary disabled={unavailable} press={() => run(async (session, signal) => {
                    await applySettings(session, signal, { ...settings, rules: preview.rules, offset: preview.offset });
                    if (!signal.aborted) { setPreview(undefined); setFileNotice(t('danmaku:saved')); }
                  })} />
                </View>
              </View>}
              {!!fileNotice && <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{fileNotice}</Text>}
            </>}
          </ScrollView>
          {busy ? <Text className="text-ink text-lg">{t('danmaku:loading')}</Text> : count !== undefined &&
            <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{t('danmaku:loaded', { count })}</Text>}
          {saveError && <Text accessibilityRole="alert" className="text-ink text-lg">{t('danmaku:saveFailed')}</Text>}
          {(error || rendererError) && <Text accessibilityRole="alert" className="text-ink text-lg">{t(error ?? 'danmaku:rendererError')}</Text>}
        </View>
      </View>
    </Modal>
  </>;
});
