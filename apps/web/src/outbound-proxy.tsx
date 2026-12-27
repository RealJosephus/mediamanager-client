import { useEffect, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { defaultOutboundProxy, normalizeOutboundProxy, withProxyCredentials, type OutboundProxy } from '@mediamanager/app-state/outbound-proxy';
import { useMessages } from '@mediamanager/i18n/react';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import { proxyPac } from './proxy-pac';

function exportPac(proxy: OutboundProxy) {
  const blob = new Blob([proxyPac(proxy)], { type: 'application/x-ns-proxy-autoconfig' });
  const a = document.createElement('a');
  a.download = 'mediamanager.pac';
  a.href = URL.createObjectURL(blob);
  document.body.append(a);
  try { a.click(); } finally {
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }
}

export function OutboundProxySettings() {
  const t = useMessages(), native = isTauri();
  const [draft, setDraft] = useState<OutboundProxy>({ ...defaultOutboundProxy });
  const [credentials, setCredentials] = useState({ username: '', password: '', forget: false });
  const [busy, setBusy] = useState(native);
  const [readFailed, setReadFailed] = useState(false);
  const [webOverride, setWebOverride] = useState(true);
  const [revision, retry] = useState(0);
  const [status, setStatus] = useState<'outboundProxyInvalid' | 'outboundProxyFailed' | 'outboundProxySaved'>();
  // The host owns the settings. Do not copy saved credentials into a form,
  // localStorage, the shared preference database or a plugin message.
  const stored = useRef<URL | undefined>(undefined);
  function accept(settings: OutboundProxy) {
    const url = settings.url ? new URL(settings.url) : undefined;
    stored.current = url;
    setDraft({ ...settings, url: url?.origin ?? '' });
    setCredentials({ username: '', password: '', forget: false });
    setReadFailed(false);
  }
  useEffect(() => {
    if (!native) return;
    let live = true;
    setBusy(true);
    setStatus(undefined);
    void invoke<boolean>('get_web_proxy_support').catch(() => false).then(supported => {
      if (live) setWebOverride(supported);
    });
    void invoke<OutboundProxy>('get_network_proxy').then(value => {
      if (live) accept(normalizeOutboundProxy(value));
    }).catch(() => { if (live) { setReadFailed(true); setStatus('outboundProxyFailed'); } })
      .finally(() => { if (live) setBusy(false); });
    return () => { live = false; stored.current = undefined; };
  }, [native, revision]);
  function edit(next: Partial<OutboundProxy>) {
    setStatus(undefined);
    setDraft({ ...draft, ...next });
    if ('url' in next || 'mode' in next) setCredentials({ username: '', password: '', forget: false });
  }
  const inline = draft.url.includes('@');
  let same = false;
  try { same = !inline && !!stored.current?.username && new URL(draft.url).origin === stored.current.origin; }
  catch { /* Incomplete input. */ }
  async function save() {
    if (busy) return;
    let next: OutboundProxy;
    try {
      if (!native) { exportPac(draft); setStatus(undefined); return; }
      next = withProxyCredentials(draft, credentials, stored.current);
    } catch { setStatus('outboundProxyInvalid'); return; }
    setBusy(true);
    setStatus(undefined);
    try {
      await invoke('set_network_proxy', { settings: next });
      accept(next);
      setStatus('outboundProxySaved');
    } catch { setStatus('outboundProxyFailed'); }
    finally { setBusy(false); }
  }
  return <section className="mm-settings-card mm-outbound" aria-label={t('home:outboundProxy')} aria-busy={busy}>
    {readFailed && <button type="button" className="secondary" disabled={busy}
      onClick={() => retry(n => n + 1)}>{t('common:retry')}</button>}
    <ChoiceMenu<OutboundProxy['mode']> label={t('home:outboundProxy')} value={draft.mode} disabled={busy}
      choices={[
        { value: 'system', label: t('home:outboundProxySystem') },
        { value: 'manual', label: t('home:outboundProxyManual') },
        { value: 'direct', label: t('home:outboundProxyDirect') },
      ]} onChange={mode => edit({ mode })} />
    <p>{t(native ? 'home:outboundProxyHint' : 'home:outboundProxyBrowser')}</p>
    {stored.current && draft.mode !== 'manual' && <p role="status">{t('home:outboundProxyReset')}</p>}
    {native && !webOverride && draft.mode !== 'system' &&
      <p role="status">{t('home:outboundProxyEmbedded')}</p>}
    {draft.mode === 'manual' && <>
      <label>{t('home:outboundProxyUrl')}
        <input type={inline ? 'password' : 'text'} autoComplete="off" autoCapitalize="none"
          dir="ltr" spellCheck={false} inputMode="url" disabled={busy} value={draft.url} maxLength={2048}
          placeholder="http://proxy.example.org:8080" onChange={event => edit({ url: event.target.value })} />
      </label>
      {native ? <>
        <div className="mm-settings-grid-2" role="group" aria-label={t('home:outboundProxyAuth')}>
          <label>{t('home:outboundProxyUsername')}
            <input autoComplete="off" autoCapitalize="none" spellCheck={false} dir="auto" disabled={busy || inline || credentials.forget}
              value={credentials.username} placeholder={same && !credentials.forget ? '••••••' : ''}
              onChange={event => { setStatus(undefined); setCredentials({ ...credentials, username: event.target.value }); }} />
          </label>
          <label>{t('home:outboundProxyPassword')}
            <input type="password" autoComplete="new-password" disabled={busy || inline || credentials.forget}
              value={credentials.password} placeholder={same && !credentials.username && !credentials.forget ? '••••••' : ''}
              onChange={event => { setStatus(undefined); setCredentials({ ...credentials, password: event.target.value }); }} />
          </label>
        </div>
        {same && <SettingSwitch label={t('home:outboundProxyForget')} checked={credentials.forget} disabled={busy}
          onChange={forget => { setStatus(undefined); setCredentials({ username: '', password: '', forget }); }} />}
      </> : <p>{t('home:outboundProxyNoCredentials')}</p>}
      <label>{t('home:outboundProxyBypass')}
        <input dir="ltr" spellCheck={false} autoComplete="off" autoCapitalize="none" disabled={busy} maxLength={4096}
          placeholder=".example.org, 192.168.0.0/16, [::1]:8080" value={draft.bypass}
          onChange={event => edit({ bypass: event.target.value })} />
      </label>
    </>}
    {(native || draft.mode !== 'system') && <button className="primary" type="button" disabled={busy}
      onClick={() => void save()}>{t(native ? 'home:save' : 'home:outboundProxyPac')}</button>}
    {status && <p role={status === 'outboundProxySaved' ? 'status' : 'alert'}>
      {status === 'outboundProxySaved' ? t('home:outboundProxySaved')
        : status === 'outboundProxyFailed' ? t('home:outboundProxyFailed') : t('home:outboundProxyInvalid')}
    </p>}
  </section>;
}
