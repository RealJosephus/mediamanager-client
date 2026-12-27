import { defaultOutboundProxy, withProxyCredentials, type OutboundProxy } from '@mediamanager/app-state/outbound-proxy';
import { useMessages } from '@mediamanager/i18n/react';
import { useState } from 'react';
import { TextInput, View } from 'react-native';
import { Text } from './LocalizedText';
import { Action } from './Action';
import { readOutboundProxy, saveOutboundProxy } from './tv-network';

const blank = { username: '', password: '', forget: false };

function profile(settings: OutboundProxy) {
  const stored = settings.url ? new URL(settings.url) : undefined;
  return { stored, draft: { ...settings, url: stored?.origin ?? '' }, credentials: blank };
}

export function TVProxySettings({ recover }: { recover?: () => void }) {
  const t = useMessages();
  const [{ draft, stored, credentials }, update] = useState(() => {
    try { return profile(readOutboundProxy()); } catch { return profile(defaultOutboundProxy); }
  });
  const [status, setStatus] = useState<'idle' | 'busy' | 'invalid' | 'failed' | 'saved'>(recover ? 'failed' : 'idle');
  const busy = status === 'busy';
  function change(patch: Partial<OutboundProxy>) {
    setStatus('idle');
    update(old => ({ ...old, draft: { ...old.draft, ...patch },
      credentials: 'url' in patch || 'mode' in patch ? blank : old.credentials }));
  }
  function authenticate(patch: Partial<typeof blank>) {
    setStatus('idle');
    update(old => ({ ...old, credentials: { ...old.credentials, ...patch } }));
  }
  let same = false;
  try { same = !!stored?.username && new URL(draft.url).origin === stored.origin; } catch { /* Still editing. */ }
  const inline = draft.url.includes('@');
  const masked = same && !credentials.forget && !credentials.username;
  function input(field: 'username' | 'password' | 'url' | 'bypass') {
    const auth = field === 'username' || field === 'password';
    const editable = !busy && !(auth && (credentials.forget || inline));
    const label = t(field === 'url' ? 'home:outboundProxyUrl' : field === 'bypass' ? 'home:outboundProxyBypass'
      : field === 'username' ? 'home:outboundProxyUsername' : 'home:outboundProxyPassword');
    return <View className={auth ? 'flex-1 gap-1' : 'gap-1'}>
      <Text className="text-ink text-lg">{label}</Text>
      <TextInput className="bg-stage text-ink border-2 border-secondary focus:border-white rounded-lg px-4 py-2 text-xl"
        accessibilityLabel={label} autoCorrect={false} autoCapitalize="none" autoComplete="off" importantForAutofill="no"
        secureTextEntry={field === 'password' || (field === 'url' && inline)} maxLength={field === 'bypass' ? 4096 : 2048}
        placeholder={auth && masked && !inline ? '••••••' : undefined} editable={editable} focusable={editable}
        style={{ writingDirection: 'ltr', textAlign: 'left' }} value={auth ? credentials[field] : draft[field]}
        onChangeText={value => auth ? authenticate({ [field]: value }) : change({ [field]: value })} />
    </View>;
  }
  async function save() {
    if (busy) return;
    let value: OutboundProxy;
    try { value = withProxyCredentials(draft, credentials, stored); }
    catch { setStatus('invalid'); return; }
    setStatus('busy');
    try {
      await saveOutboundProxy(value);
      update(profile(value));
      setStatus('saved');
      recover?.();
    } catch { setStatus('failed'); }
  }
  return <View className="gap-4 rounded-xl bg-stage p-4 border border-[#262628]">
    <Text className="text-ink text-xl font-semibold">{t('home:outboundProxy')}</Text>
    <Text className="text-secondary text-lg">{t('home:outboundProxyHint')}</Text>
    {stored && draft.mode !== 'manual' && <Text accessibilityLiveRegion="polite" className="text-ink text-lg">
      {t('home:outboundProxyReset')}
    </Text>}
    <View className="flex-row flex-wrap gap-3">
      {(['system', 'manual', 'direct'] as const).map(mode => <Action key={mode} disabled={busy}
        label={t(mode === 'system' ? 'home:outboundProxySystem' : mode === 'manual' ? 'home:outboundProxyManual' : 'home:outboundProxyDirect')}
        checked={draft.mode === mode} preferred={!!recover && mode === 'system'} press={() => change({ mode })} />)}
    </View>
    {draft.mode === 'manual' && <>
      {input('url')}
      <View className="flex-row gap-4" accessibilityLabel={t('home:outboundProxyAuth')}>
        {input('username')}
        {input('password')}
      </View>
      {same && !inline && <View className="flex-row"><Action label={t('home:outboundProxyForget')} disabled={busy}
        checked={credentials.forget} press={() => authenticate({ ...blank, forget: !credentials.forget })} /></View>}
      {input('bypass')}
    </>}
    {status === 'saved' && <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{t('home:outboundProxySaved')}</Text>}
    {(status === 'invalid' || status === 'failed') && <Text accessibilityRole="alert" className="text-red-200 text-lg">
      {t(status === 'invalid' ? 'home:outboundProxyInvalid' : 'home:outboundProxyFailed')}
    </Text>}
    <View className="flex-row"><Action primary disabled={busy} pending={busy} label={t('home:save')} press={() => void save()} /></View>
  </View>;
}
