import type { ProfileRenewal } from '@mediamanager/app-state/profile-lock';
import type { ServerMatch } from '@mediamanager/app-state/server-probe';
import { withoutSecrets, type ConnectionFlowRequest, type ConnectionForm } from '@mediamanager/app-state/connection-form';
import { schemaFieldError, schemaText } from '@mediamanager/app-state/schema-fields';
import { useMessages } from '@mediamanager/i18n/react';
import type { MessageKey } from '@mediamanager/i18n';
import { isUiFieldVisible, pluginInputValues, resolveSchemaText, type ConnectionBlock, type UiFieldValue, type UiSchemaDocument } from '@mediamanager/plugin-sdk';
import { useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { createDeviceId, type ConnectSlotRequest, type RegisteredSourcePluginInfo } from './library-source';
import { defaultValuesForSchema, PluginFields, useConnectionFeedback, type PluginFieldValues } from './plugin-fields';
import { InlineError } from './empty-state';
import { Modal, revealFormControl } from './modal';
import { ChoiceMenu } from './selection-controls';
import { Icon } from './icon';

type Plugin = RegisteredSourcePluginInfo;

function serverAddress(input: string) {
  const value = input.trim();
  if (!value || /[\\?#\s]/.test(value)) return;
  const address = /^https?:\/\//i.test(value) ? value : 'https://' + value;
  if (!/^https?:\/\/[^/]/i.test(address) || value.includes('://') && address !== value) return;
  try {
    const url = new URL(address);
    if (!url.username && !url.password && url.port !== '0') return address;
  } catch { /* Report the issue next to the address field. */ }
}

// A Web client under /web/ follows the visible origin, including any
// reverse proxy prefix. Neither links nor fragments select another host.
export function hostedSource() {
  if ('__TAURI_INTERNALS__' in window || window !== window.top || !/^https?:$/.test(location.protocol)
    || !/\/web\/(?:index\.html)?$/i.test(location.pathname)) return;
  const prefix = location.pathname.replace(/\/web\/(?:index\.html)?$/i, '');
  if (prefix.includes('//') || /%(?:0[0-9a-f]|1[0-9a-f]|2f|5c|7f)/i.test(prefix)) return;
  return serverAddress(location.origin + prefix);
}

function partition(schema: UiSchemaDocument, advanced: boolean) {
  return { ...schema, sections: schema.sections.map(section => ({ ...section,
    fields: section.fields.filter(field => field.id !== 'address' && (field.kind !== 'secret' && !field.autocomplete) === advanced),
  })).filter(section => section.fields.length) };
}

export function ServerLogin({ plugins, locale, renewing, adding, busy, error, challenge, allowCode, clearError, hosted,
  detect, connect, assist, openGuide }: {
  plugins: Plugin[]; locale: string; renewing?: ProfileRenewal; adding: boolean; busy: boolean;
  error?: MessageKey; challenge?: ReactNode; allowCode: boolean; clearError(): void;
  detect(address: string, signal: AbortSignal, pluginId?: string): Promise<ServerMatch | undefined>; connect(request: ConnectSlotRequest, code: boolean): void;
  assist(request: ConnectionFlowRequest): void;
  hosted?: string;
  openGuide(id: string, button: HTMLButtonElement): void;
}) {
  const t = useMessages(), id = useId();
  const automatic = plugins.find(plugin => plugin.serverProbe);
  const [manual, select] = useState(renewing?.pluginId ?? (automatic ? undefined : plugins[0]!.id));
  const [result, identify] = useState<string>(), [checking, check] = useState(false);
  const [serverName, setServerName] = useState<string>();
  const [setupRequired, setSetupRequired] = useState(false);
  const [waiting, wait] = useState(false), [invalid, invalidate] = useState(false);
  const [invalidField, report] = useState<{ id: string; message: string }>();
  const [review, reviewAddress] = useReducer(value => value + 1, 0);
  const pending = useRef<{ address: string; controller: AbortController; request: Promise<ServerMatch | undefined> }>(undefined);
  const plugin = plugins.find(item => item.id === (manual ?? result)) ?? automatic ?? plugins[0]!;
  const [values, set] = useState<PluginFieldValues>(() => ({ ...defaultValuesForSchema(plugin.uiSchema),
    ...hosted && automatic && !renewing && { address: hosted },
    ...renewing?.address && { address: renewing.address }, ...renewing?.username && { username: renewing.username },
    ...renewing?.isApiKeyAdmin && { loginMethod: 'api-key' } }));
  const [alias, rename] = useState('');
  const device = useRef(renewing?.deviceId);
  const firstHostedVisit = useRef(!!hosted);
  const form = useRef<HTMLFormElement>(null), address = useRef<HTMLInputElement>(null);
  const advanced = useRef<HTMLDetailsElement>(null);
  const locked = busy || waiting;
  const schema = plugin.uiSchema;
  const inputs = useMemo(() => ({ ...defaultValuesForSchema(schema), ...values }), [schema, values]);
  const endpoint = plugin.serverProbe && schema?.sections.flatMap(section => section.fields).find(field => field.id === 'address');
  const current = typeof values.address === 'string' ? values.address : '';
  const failed = !manual && result === '';
  const supportsSetup = (source: Plugin) => !renewing && allowCode && source.capabilities.includes('connectionFlow')
    && !!source.serverProbe?.info?.setupComplete;
  const canProbe = !manual || supportsSetup(plugin);
  const issue = useMemo(() => {
    if (error !== 'library:loginError') return invalidField;
    const field = schema?.sections.flatMap(section => section.fields).find(field =>
      field.autocomplete === 'current-password' && isUiFieldVisible(field, inputs));
    return field && { id: field.id, message: t(error) };
  }, [schema, inputs, error, invalidField, t]);
  const failure = error && !issue ? t(error) : undefined;

  // Only an explicit submission may interrupt editing. A background probe never takes focus.
  useLayoutEffect(() => {
    const input = address.current;
    if (!review || !input?.getClientRects().length || input.disabled) return;
    input.focus({ preventScroll: true });
    revealFormControl(input);
  }, [review]);

  // Detection can insert a sign-in method below the alias after the keyboard has already opened.
  useLayoutEffect(() => {
    advanced.current?.querySelector(':scope > label input:focus')?.scrollIntoView({ block: 'nearest' });
  }, [manual, result]);

  useLayoutEffect(() => {
    const node = form.current;
    if (!node) return;
    if (hosted && current === hosted && !renewing && !challenge && endpoint && canProbe)
      void probe(hosted, manual, true);
    // Let the parent dialog acquire the top layer before choosing its initial field.
    const frame = requestAnimationFrame(() => {
      // WebKit can defer this frame until a background tab becomes visible.
      // Preserve the field already chosen by the user or a password manager.
      if (node.contains(node.ownerDocument.activeElement) && node.ownerDocument.activeElement?.matches('input, textarea')) return;
      if (renewing) {
        const field = node.querySelector<HTMLInputElement>('input[type=password]:enabled') ?? node.querySelector<HTMLInputElement>('input:enabled');
        field?.focus();
      } else if (matchMedia('(pointer: fine)').matches) address.current?.focus({ preventScroll: true });
    });
    return () => { cancelAnimationFrame(frame); pending.current?.controller.abort(); pending.current = undefined; };
  }, [renewing, challenge != null]);

  useConnectionFeedback(form, locked, issue, failure);

  function clear() { report(undefined); clearError(); }
  function change(key: string, value: UiFieldValue) {
    clear();
    set(prev => ({ ...prev, [key]: value }));
  }
  function resetProbe() {
    pending.current?.controller.abort();
    pending.current = undefined;
    identify(undefined); check(false); invalidate(false); setServerName(undefined); setSetupRequired(false);
  }
  function changePlugin(next: string) {
    const target = plugins.find(item => item.id === next) ?? automatic!;
    resetProbe(); clear(); select(next || undefined);
    device.current = undefined;
    set({ ...defaultValuesForSchema(target.uiSchema), ...target.serverProbe && plugin.serverProbe && {
      address: current, username: values.username ?? '', password: values.password ?? '',
    } });
    if (current && (!next || supportsSetup(target))) void probe(current, next || undefined);
  }
  function probe(value: string, selected?: string, initial = false) {
    const url = serverAddress(value);
    if (!url) { invalidate(true); return; }
    if (pending.current?.address === url) return pending.current;
    pending.current?.controller.abort();
    identify(undefined); check(true);
    const controller = new AbortController();
    const request = detect(url, controller.signal, selected).catch(() => undefined);
    const entry = pending.current = { address: url, controller, request };
    void request.then(found => {
      if (pending.current !== entry) return;
      identify(found?.id ?? ''); check(false);
      setServerName(found?.serverName);
      const source = found && plugins.find(item => item.id === found.id);
      const setup = !!(source && supportsSetup(source) && found?.setupRequired);
      setSetupRequired(setup);
      if (setup) set(previous => withoutSecrets(source?.uiSchema, withoutSecrets(schema, previous)));
      if (initial && firstHostedVisit.current) {
        firstHostedVisit.current = false;
        if (setup && source && found?.address === hosted && url === hosted) {
          resetProbe();
          assist({ id: createDeviceId(), address: url, pluginId: source.id, deviceId: device.current ??= createDeviceId() });
          return;
        }
      }
      if (found && found.address !== url) {
        entry.address = found.address;
        change('address', found.address);
      }
      if (!found) pending.current = undefined;
    });
    return entry;
  }
  async function submit(code: boolean | 'assist') {
    if (locked) return;
    clear();
    let target = plugin;
    let setup = setupRequired;
    let detectedName = serverName;
    const url = endpoint ? serverAddress(current) : code === 'assist' && accessField
      ? serverAddress(String(inputs[accessField.id] ?? '')) : undefined;
    if ((endpoint || code === 'assist') && !url) {
      if (endpoint) { invalidate(true); reviewAddress(); }
      else if (accessField) report({ id: accessField.id, message: t('library:addressError') });
      return;
    }
    if (url && endpoint && canProbe && (result === undefined || failed)) {
      const entry = probe(url, manual)!;
      wait(true);
      const found = await entry.request;
      wait(false);
      if (!form.current || entry.controller.signal.aborted) return;
      if (found) {
        if (pending.current !== entry) return;
        // Show a corrected API base before credentials are sent to it.
        if (found.address !== url) { reviewAddress(); return; }
        const match = plugins.find(item => item.id === found.id);
        if (!match) return;
        target = match;
        detectedName = found.serverName;
        if (supportsSetup(match) && found.setupRequired) setup = true;
      } else if (!manual) { reviewAddress(); return; }
    }
    if (code === 'assist' || setup) {
      if (!url || !allowCode || !target.capabilities.includes('connectionFlow')) return;
      // Recovery keeps the detected product and status row in place when
      // focus returns. Setup can change that server's public startup state.
      if (setup) resetProbe();
      set(previous => withoutSecrets(target.uiSchema, previous));
      assist({ id: createDeviceId(), address: url, pluginId: target.id, deviceId: device.current ??= createDeviceId() });
      return;
    }
    const input = { ...defaultValuesForSchema(target.uiSchema), ...values, ...url && { address: url } };
    const problem = !code && schemaFieldError(target.uiSchema, input);
    if (problem) { report({ id: problem.field.id, message: problem.message }); return; }
    connect({ pluginId: target.id, reauthenticateSlotId: renewing?.slotId, deviceId: device.current ??= createDeviceId(),
      detectedName, serverName: renewing ? undefined : alias.trim() || undefined, values: pluginInputValues(target.uiSchema, input, false) }, code);
  }

  if (challenge) return challenge;
  const accessField = endpoint || schema?.sections.flatMap(section => section.fields).find(field => field.format === 'url');
  const props = { locale, busy: locked, values: inputs, change, validation: { issue },
    scope: endpoint ? 'server' : plugin.id };
  const extra = endpoint && schema ? partition(schema, true) : undefined;
  const picker = <ChoiceMenu<string> label={t('library:sourcePlugin')} hideLabel={!!endpoint}
    value={manual ?? ''} disabled={locked || !!renewing}
    choices={[...automatic ? [{ value: '', label: t('library:autoDetect'),
      triggerLabel: result ? plugin.serverProbe?.names[0] ?? plugin.name : t('common:automatic') }] : [],
      ...plugins.map(item => ({ value: item.id, label: item.name, triggerLabel: item.serverProbe?.names[0] }))]}
    onChange={changePlugin} />;
  return <form ref={form} className="server-login connection-form" noValidate onSubmit={event => {
    event.preventDefault(); void submit(false);
  }}>
    {endpoint ? <div className="server-address" data-manual={manual ? true : undefined}>
      <div className="server-address-heading">
        <label htmlFor={id}>{schemaText(schema, endpoint.labelKey, endpoint.label, locale)}</label>
        <div className="server-detection" aria-live="polite" data-matched={!!result || undefined}>
          {result && <Icon name="check" size={14} />}{picker}
        </div>
      </div>
      <input id={id} ref={address} required type="url" inputMode="url" dir="ltr" spellCheck={false} autoComplete="url"
        autoCapitalize="none" placeholder="https://example.com" enterKeyHint="next" value={current} disabled={locked}
        aria-invalid={invalid || failed || undefined} aria-describedby={invalid || failed ? id + '-error' : undefined}
        onChange={event => {
          const value = event.currentTarget.value;
          resetProbe(); clear();
          if (!manual) set(prev => ({ address: value, username: prev.username ?? '', password: prev.password ?? '' }));
          else change('address', value);
          if (canProbe && (event.nativeEvent as InputEvent).inputType === 'insertFromPaste' && serverAddress(value)) void probe(value, manual);
        }}
        onBlur={() => {
          if (!current || locked) return;
          const url = serverAddress(current);
          if (!url) { invalidate(true); return; }
          if (current !== url) change('address', url);
          if (canProbe && result === undefined) void probe(url, manual);
        }}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          if (!serverAddress(current)) { invalidate(true); reviewAddress(); }
          else if (setupRequired) void submit('assist');
          else form.current?.querySelector<HTMLInputElement>('.login-credentials input')?.focus();
        }} />
      <div className="server-address-status">
        {(invalid || failed)
          ? <InlineError id={id + '-error'}>{t(invalid ? 'library:addressError' : 'library:unrecognizedServer')}</InlineError>
          : checking
            ? <div className="server-probing" aria-live="polite"><span className="mm-spinner" aria-hidden="true" /><span>{t('library:detecting')}</span></div>
            : serverName
              ? <div className="server-name" aria-live="polite"><Icon name="server" size={14} /><bdi>{serverName}</bdi></div>
              : null}
      </div>
    </div> : picker}
    {setupRequired && <p className="setup-notice" role="status">{t('library:setupNeeded')}</p>}
    {!setupRequired && schema && <div className="login-credentials">
      <PluginFields {...props} login schema={endpoint ? partition(schema, false) : schema} />
    </div>}
    {renewing && <p dir="auto">{[renewing.serverName, renewing.username].filter(Boolean).join(' · ')}</p>}
    {!setupRequired && (!renewing || !!extra?.sections.length) && <details ref={advanced} className="login-options" onToggle={event => {
      const options = event.currentTarget;
      if (!options.open || options.querySelector('input:focus')) return;
      const body = options.closest('.connection-body');
      if (!body) return;
      const actions = form.current?.querySelector('.login-actions');
      const fits = actions && actions.getBoundingClientRect().bottom - options.getBoundingClientRect().top <= body.clientHeight - 24;
      (fits ? actions : options).scrollIntoView({ block: options.clientHeight > body.clientHeight - 24 ? 'start' : 'nearest' });
    }}>
      <summary><Icon name="sliders" size={16} />{t('library:moreOptions')}<Icon name="down" size={16} /></summary>
      {!renewing && <label>{t('library:sourceLabel')}<input dir="auto" autoComplete="off" disabled={locked}
        value={alias} placeholder={serverName} onChange={event => rename(event.target.value)} /></label>}
      {extra && (manual || result) && <PluginFields {...props} schema={extra} />}
    </details>}
    {failure && <p role="alert" className="login-error"><Icon name="warning" size={17} />{failure}</p>}
    <div className="login-actions">
      <button className="primary" disabled={locked}>{locked ? <span role="status">{t(waiting ? 'library:detecting' : 'library:connecting')}</span>
        : t(setupRequired ? 'library:setupServer' : renewing ? 'home:reconnect' : adding ? 'library:addSource' : 'library:signIn')}</button>
      {!setupRequired && allowCode && plugin.capabilities.includes('deviceSignIn') && <button type="button" className="secondary"
        disabled={locked} onClick={() => void submit(true)}>{t('library:deviceSignIn')}</button>}
    </div>
    {!setupRequired && allowCode && accessField && plugin.capabilities.includes('connectionFlow') && (
      <button type="button" className="connection-assist" disabled={locked} onClick={() => void submit('assist')}>
        {t('library:connectionFlow')}
      </button>
    )}
    {!renewing && !setupRequired && plugins.map(item => item.connectionGuide && (!manual || manual === item.id) &&
      <button key={item.id} type="button" disabled={locked} className="guide-row"
        onClick={event => openGuide(item.id, event.currentTarget)}>
        <Icon name="server" size={19} />
        <span><bdi>{resolveSchemaText(item.connectionGuide, 'title', item.connectionGuide.title, locale)}</bdi>
          <small dir="auto">{item.name}</small></span><Icon name="chevron-right" size={16} />
      </button>)}
  </form>;
}

function ConnectionSummary({ blocks }: { blocks: readonly ConnectionBlock[] }) {
  return <div className="connection-summary">{blocks.map(({ kind, text, label }, index) => {
    const symbol = kind === 'warning' ? 'warning' : kind === 'success' ? 'check' : kind === 'identity' ? 'server'
      : kind === 'path' ? 'folder' : undefined;
    return <div key={index} data-kind={kind} role={kind === 'warning' ? 'alert' : undefined}>
      {symbol && <Icon name={symbol} size={kind === 'identity' ? 20 : 16} />}
      {label && <bdi>{label}</bdi>}
      <span dir="auto">{text}</span>
    </div>;
  })}</div>;
}

function connectionSubtitle(identity: ConnectionForm['identity']) {
  if (!identity) return;
  const { label, text } = identity;
  return <div className="connection-target" title={label ? label + ' · ' + text : text}>
    {label && <><bdi>{label}</bdi><span> · </span></>}
    <bdi>{text}</bdi>
  </div>;
}

export function leaveConnectionStep(flow: ConnectionForm) {
  if (flow.back && !flow.form?.busy) flow.submit(flow.back.values);
  else flow.cancel();
}

// Connection pages replace the current dialog level. Keep the same header,
// scroll container and back action as sign-in and the connection guide.
export function ConnectionModal({ flow, title, navigation, onCancel, children }: {
  flow: ConnectionForm; title: string; navigation: NonNullable<ComponentProps<typeof Modal>['navigation']>;
  onCancel(): void; children: ReactNode;
}) {
  const t = useMessages();
  const page = flow.form?.page;
  const heading = useRef<HTMLHeadingElement>(null);
  const watching = useRef(false);
  useLayoutEffect(() => {
    const node = heading.current;
    const refreshing = watching.current && !!page?.pollIntervalMs;
    watching.current = !!page?.pollIntervalMs;
    if (!node || !page || refreshing) return;
    node.closest('dialog')?.querySelector('.connection-body')?.scrollTo(0, 0);
    node.focus({ preventScroll: true });
  }, [page]);
  return <Modal title={page?.title ?? title} className={'mm-connect-wizard' + (flow.active ? ' connection-steps' : '')}
    dismissOnBackdrop={!flow.active} onCancel={flow.active ? () => leaveConnectionStep(flow) : onCancel}
    navigation={flow.active ? { icon: 'back', heading, subtitle: connectionSubtitle(flow.identity), buttonRef: navigation.buttonRef,
      actions: flow.form?.busy && page && <span role="status" aria-label={t('library:loading')} className="mm-spinner" />,
      label: flow.form?.busy ? t('common:cancel') : flow.back?.label ??
        (page?.submitLabel ? t(page.pollIntervalMs ? 'common:close' : 'common:cancel') : undefined) } : navigation}>
    <div className={'connection-body' + (flow.active ? ' connection-step-content' : '')}>{children}</div>
  </Modal>;
}

export function ConnectionSteps({ flow, locale }: { flow: ConnectionForm; locale: string }) {
  const t = useMessages(), form = useRef<HTMLFormElement>(null), id = useId();
  const { page, busy, error, values, issue, externalImage } = flow.form!;
  const primary = flow.choices?.find(choice => choice.hint?.primary);
  const { blocks } = flow;
  useConnectionFeedback(form, busy, issue, error && t(error));
  useLayoutEffect(() => {
    const hide = () => { if (document.hidden) flow.clearSecrets(); };
    document.addEventListener('visibilitychange', hide);
    return () => document.removeEventListener('visibilitychange', hide);
  }, [flow.clearSecrets]);
  return <form ref={form} className="server-login connection-form" noValidate autoComplete="off"
    aria-busy={busy} onSubmit={event => { event.preventDefault(); if (!flow.choices) flow.submit(); }}>
    {busy && !page && <p className="connection-loading" role="status"><span className="mm-spinner" />{t('library:loading')}</p>}
    {page && <>
      {!!blocks?.length && <ConnectionSummary blocks={blocks} />}
      {!page.blocks && page.description && <p className="connection-instructions" dir="auto">{page.description}</p>}
      {page.externalUrl && <div className="mm-connect-qr-card connection-portal">
        {externalImage && <img alt={t('library:externalPageQr', { host: new URL(page.externalUrl).hostname })}
          width={196} height={196} src={'data:image/png;base64,' + btoa(Array.from(externalImage, b => String.fromCharCode(b)).join(''))} />}
        <div>
          <p className="connection-instructions" dir="ltr"><bdi>{page.externalUrl}</bdi></p>
          <a target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" href={page.externalUrl}>
            {t('library:openExternalPage')}
          </a>
        </div>
      </div>}
      {flow.choices ? <div className="guide-topics connection-choices">
        {flow.choices.map((choice, index) => choice === primary ? null : <button key={index} className="guide-row" type="button" disabled={busy}
          aria-label={choice.label} aria-describedby={choice.hint?.description ? id + '-hint-' + index : undefined}
          onClick={() => flow.submit(choice.values)}>
          {choice.hint && <Icon name={choice.hint.icon} size={19} />}
          <span><bdi>{choice.label}</bdi>
            {choice.hint?.description && <small dir="auto" id={id + '-hint-' + index}>{choice.hint.description}</small>}
          </span>
          <Icon name="chevron-right" size={17} />
        </button>)}
      </div> : flow.inputs && <PluginFields login schema={flow.inputs} locale={locale} scope={'connection-' + page.revision}
        values={values} busy={busy} change={flow.change} validation={{ issue }} />}
      {page.details && <details key={page.revision} className="login-options connection-details">
        <summary><bdi>{page.details.label}</bdi><Icon name="down" size={16} /></summary>
        <p dir="auto" className="connection-instructions">{page.details.text}</p>
      </details>}
    </>}
    {error && <p role="alert" className="login-error">{t(error)}</p>}
    {(page || error) && (!flow.choices || primary) && <div className="login-actions">
      {primary && <button className="primary" type="button" disabled={busy} onClick={() => flow.submit(primary.values)}>
        <Icon name={primary.hint!.icon} size={17} /><bdi>{primary.label}</bdi>
      </button>}
      {page?.submitLabel && !flow.choices && <button className="primary" type="submit" disabled={busy}>{page.submitLabel}</button>}
      {!page?.submitLabel && <button className="primary" type="button" onClick={flow.cancel}>{t('common:done')}</button>}
    </div>}
  </form>;
}
