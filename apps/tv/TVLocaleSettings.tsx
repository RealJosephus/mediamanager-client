import type { AccountHome, HomeClient, LibraryHome } from '@mediamanager/app-state/home';
import { displayMenus } from '@mediamanager/app-state/home-editor';
import type { useLocalePreferences } from '@mediamanager/app-state/preferences';
import {
  supportedCollatorCatalog,
  supportedLocaleCatalog,
  supportedTrackLanguageCatalog,
  type HourCyclePreference,
} from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { Action } from './Action';
import { TVChoices } from './PluginFields';

export function TVLocaleSettings({
  localePrefs,
  preferredAccount,
  homeClient,
  home,
}: {
  readonly localePrefs: ReturnType<typeof useLocalePreferences>;
  readonly preferredAccount?: AccountHome;
  readonly homeClient?: Pick<HomeClient, 'updatePresentation'>;
  readonly home?: Pick<LibraryHome, 'replace'>;
}) {
  const t = useMessages();
  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState('');
  const [syncError, setSyncError] = useState(false);
  const canSyncTracks = Boolean(
    preferredAccount?.slot.playable && !preferredAccount.slot.isApiKeyAdmin && homeClient,
  );

  async function syncTracksToServer() {
    if (!preferredAccount || !homeClient || syncing) return;
    setSyncing(true);
    setSyncError(false);
    setSyncNotice('');
    try {
      const audioLang = localePrefs.values.audioLanguage === 'original'
        ? ''
        : localePrefs.values.audioLanguage === 'follow-ui'
          ? localePrefs.values.uiLocale
          : localePrefs.values.audioLanguage;
      const subLang = localePrefs.values.subtitleLanguage === 'off'
        ? ''
        : localePrefs.values.subtitleLanguage === 'follow-ui'
          ? localePrefs.values.uiLocale
          : localePrefs.values.subtitleLanguage;
      const updated = await homeClient.updatePresentation(
        preferredAccount.slot.slotId,
        preferredAccount.model.revision,
        {
          settings: {
            ...(audioLang && audioLang !== 'system' ? { audioLanguage: audioLang } : {}),
            ...(subLang && subLang !== 'system' ? { subtitleLanguage: subLang } : {}),
            subtitleMode: localePrefs.values.subtitleMode as 'Default' | 'Always' | 'OnlyForced' | 'None' | 'Smart',
          },
        },
      );
      home?.replace(preferredAccount.slot.slotId, updated);
      setSyncNotice(t('home:syncTracksSaved', { name: preferredAccount.slot.serverName }));
    } catch {
      setSyncError(true);
    } finally {
      setSyncing(false);
    }
  }

  return (
    <View className="gap-4">
      <View className="gap-2 rounded-xl bg-stage p-4 border border-[#262628]">
        <Text className="text-ink text-xl font-semibold">{t('home:uiLanguage')}</Text>
        <Text className="text-secondary text-base">{t('home:uiLanguageHint')}</Text>
        <TVChoices
          label={t('home:uiLanguage')}
          disabled={false}
          selected={[localePrefs.uiLocale.value]}
          choices={[
            { value: 'system', label: t('common:automatic') },
            ...supportedLocaleCatalog.map(opt => ({ value: opt.value, label: opt.label })),
          ]}
          choose={value => localePrefs.uiLocale.update(value)}
        />
      </View>

      <View className="gap-2 rounded-xl bg-stage p-4 border border-[#262628]">
        <Text className="text-ink text-xl font-semibold">{t('home:formatLocale')}</Text>
        <Text className="text-secondary text-base">{t('home:formatLocaleHint')}</Text>
        <View className="flex-row flex-wrap gap-3">
          <TVChoices
            label={t('home:formatLocale')}
            disabled={false}
            selected={[localePrefs.formatLocale.value]}
            choices={[
              { value: 'follow-ui', label: t('home:uiLanguage') },
              ...supportedLocaleCatalog.map(opt => ({ value: opt.value, label: opt.label })),
            ]}
            choose={value => localePrefs.formatLocale.update(value)}
          />
          <TVChoices
            label={t('home:hourCycle')}
            disabled={false}
            selected={[localePrefs.hourCycle.value]}
            choices={[
              { value: 'auto', label: t('home:hourAuto') },
              { value: 'h23', label: t('home:hour24') },
              { value: 'h12', label: t('home:hour12') },
            ]}
            choose={value => localePrefs.hourCycle.update(value as HourCyclePreference)}
          />
        </View>
      </View>

      <View className="gap-2 rounded-xl bg-stage p-4 border border-[#262628]">
        <Text className="text-ink text-xl font-semibold">{t('home:metadataLocale')}</Text>
        <Text className="text-secondary text-base">{t('home:metadataLocaleHint')}</Text>
        <TVChoices
          label={t('home:metadataLocale')}
          disabled={false}
          selected={[localePrefs.metadataLocale.value]}
          choices={[
            { value: 'follow-ui', label: t('home:uiLanguage') },
            ...supportedLocaleCatalog.map(opt => ({ value: opt.value, label: opt.label })),
          ]}
          choose={value => localePrefs.metadataLocale.update(value)}
        />
      </View>

      <View className="gap-2 rounded-xl bg-stage p-4 border border-[#262628]">
        <Text className="text-ink text-xl font-semibold">{t('home:trackPreferences')}</Text>
        <View className="flex-row flex-wrap gap-3">
          <TVChoices
            label={t('home:audioPreference')}
            disabled={false}
            selected={[localePrefs.audioLanguage.value]}
            choices={[
              { value: 'original', label: t('library:tierOriginal') },
              { value: 'follow-ui', label: t('home:uiLanguage') },
              ...supportedTrackLanguageCatalog.map(opt => ({ value: opt.value, label: opt.label })),
            ]}
            choose={value => localePrefs.audioLanguage.update(value)}
          />
          <TVChoices
            label={t('home:subtitlePreference')}
            disabled={false}
            selected={[localePrefs.subtitleLanguage.value]}
            choices={[
              { value: 'follow-ui', label: t('home:uiLanguage') },
              { value: 'off', label: t('common:off') },
              ...supportedTrackLanguageCatalog.map(opt => ({ value: opt.value, label: opt.label })),
            ]}
            choose={value => localePrefs.subtitleLanguage.update(value)}
          />
          <TVChoices
            label={t('catalog:subtitleMode')}
            disabled={false}
            selected={[localePrefs.subtitleMode.value]}
            choices={displayMenus.subtitleMode.map(mode => ({
              value: mode,
              label: t(`catalog:${mode}` as const),
            }))}
            choose={value => localePrefs.subtitleMode.update(value as typeof localePrefs.subtitleMode.value)}
          />
        </View>
        {canSyncTracks && preferredAccount && (
          <View className="items-start pt-1">
            <Action
              label={`${t('home:syncTracksToServer')} (${preferredAccount.slot.serverName})`}
              disabled={syncing}
              press={() => void syncTracksToServer()}
            />
          </View>
        )}
        {!!syncNotice && <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{syncNotice}</Text>}
        {syncError && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('library:requestError')}</Text>}
      </View>

      <View className="gap-2 rounded-xl bg-stage p-4 border border-[#262628]">
        <Text className="text-ink text-xl font-semibold">{t('home:collatorLocale')} · {t('home:cjkGlyphs')}</Text>
        <Text className="text-secondary text-base">{t('home:cjkGlyphsHint')}</Text>
        <View className="flex-row flex-wrap gap-3">
          <TVChoices
            label={t('home:collatorLocale')}
            disabled={false}
            selected={[localePrefs.collatorLocale.value]}
            choices={[
              { value: 'follow-ui', label: t('home:uiLanguage') },
              ...supportedCollatorCatalog.map(opt => ({ value: opt.value, label: opt.label })),
            ]}
            choose={value => localePrefs.collatorLocale.update(value)}
          />
          <TVChoices
            label={t('home:cjkGlyphs')}
            disabled={false}
            selected={[localePrefs.cjkGlyphVariant.value]}
            choices={[
              { value: 'auto', label: t('home:cjkAuto') },
              { value: 'zh-CN', label: t('home:cjkSc') },
              { value: 'zh-TW', label: t('home:cjkTcTw') },
              { value: 'zh-HK', label: t('home:cjkTcHk') },
              { value: 'ja-JP', label: t('home:cjkJp') },
              { value: 'ko-KR', label: t('home:cjkKr') },
            ]}
            choose={value => localePrefs.cjkGlyphVariant.update(value as typeof localePrefs.cjkGlyphVariant.value)}
          />
        </View>
      </View>

      {localePrefs.failed && (
        <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('common:preferenceError')}</Text>
      )}
    </View>
  );
}
