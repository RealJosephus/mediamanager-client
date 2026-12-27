import { colors, tvDesignTokens as tv } from "@mediamanager/design-tokens";
import { osdControl } from '@mediamanager/host-core/player-osd';
import { ActionGlyph, type ActionIcon } from "./Icon";
import { createContext, useCallback, useContext, useState, type ComponentProps, type ReactNode, type Ref } from "react";
import { useMessages } from '@mediamanager/i18n/react';
import { navigationLabels } from '@mediamanager/app-state/back-stack';
import { Text } from './LocalizedText';
import { Modal } from './LocalizedModal';
import { findNodeHandle, Pressable, ScrollView, StyleSheet, TextInput, TVFocusGuideView, View, type LayoutChangeEvent, type PressableInstance } from "react-native";

export const TVControlsActive = createContext(true);

export function useFocusTarget() {
  const [target, setTarget] = useState<number>();
  const attach = useCallback((button: PressableInstance | null) => {
    setTarget(button ? findNodeHandle(button) ?? undefined : undefined);
  }, []);
  return [target, attach] as const;
}

export function BrowseSearch({ label, draft, change, query, search }: {
  label: string; draft: string; change(text: string): void; query: string; search(text: string): void;
}) {
  const t = useMessages();
  const submit = () => search(draft.trim());
  return <View className="flex-row items-center gap-3">
    <TextInput className="flex-1 bg-stage text-ink rounded-lg px-4 py-2 text-xl" accessibilityLabel={label} placeholder={label}
      value={draft} onChangeText={value => {
        change(value);
        if (!value && query) search('');
      }} onSubmitEditing={submit} returnKeyType="search" />
    <Action label={t('library:search')} press={submit} />
  </View>;
}

type RetryProps = { loading: boolean; retry(): void; disabled?: boolean; retryLabel?: string; preferred?: boolean };

export function RetryNotice({ error, loading, retry, disabled, retryLabel, preferred }: RetryProps & { error: string }) {
  const t = useMessages();
  return <View className="flex-row items-center gap-3">
    <Text accessibilityRole="alert" className="flex-1 text-osd">{error}</Text>
    <Action label={loading ? t('library:loading') : retryLabel ?? t('common:retry')}
      preferred={preferred} disabled={disabled} pending={loading} press={retry} />
  </View>;
}

export function PageFooter({ more, moreLabel, error, load, ...props }: RetryProps & {
  more: boolean; moreLabel?: string; error?: string; load(): void;
}) {
  const t = useMessages();
  if (error) return <RetryNotice error={error} {...props} />;
  if (more) return <Action label={props.loading ? t('library:loading') : moreLabel ?? t('home:more')}
    pending={props.loading} disabled={props.disabled} press={load} />;
  return props.loading ? <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:loading')}</Text> : null;
}

export function Reorder({ index, count, move, compact, canMove }: {
  index: number; count: number; move(to: number): void; compact?: boolean; canMove?(index: number, to: number): boolean;
}) {
  const t = useMessages();
  return <>
    <Action label={t('library:moveUp')} icon={compact ? 'up' : undefined} iconOnly={compact}
      disabled={index === 0 || canMove?.(index, index - 1) === false} press={() => move(index - 1)} />
    <Action label={t('library:moveDown')} icon={compact ? 'down' : undefined} iconOnly={compact}
      disabled={index === count - 1 || canMove?.(index, index + 1) === false} press={() => move(index + 1)} />
  </>;
}

type NavigationProps = Pick<ComponentProps<typeof Action>,
  'press' | 'ref' | 'light' | 'preferred' | 'disabled' | 'focusable' | 'onFocus' | 'nextFocusDown' | 'overlay'>;

export function NavigationAction({ icon = 'back', label, ...props }: NavigationProps & { icon?: 'back' | 'close'; label?: string }) {
  const t = useMessages();
  return <Action {...props} icon={icon} iconOnly label={label ?? t(navigationLabels[icon])} />;
}

export function LibraryHeading({ title, back, label, lang, children, ...props }: Omit<NavigationProps, 'press'> & {
  title: string; back(): void; label?: string; lang?: string; children?: ReactNode;
}) {
  return <TVFocusGuideView autoFocus style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
    <NavigationAction label={label} press={back} {...props} />
    <Text accessibilityRole="header" lang={lang} className="flex-1 text-ink text-4xl font-semibold" numberOfLines={1}>{title}</Text>
    {children}
  </TVFocusGuideView>;
}

export function PanelHeading({ title, close, nested, ...props }: Omit<NavigationProps, 'press'> & { title: string; close(): void; nested?: boolean }) {
  const action = <NavigationAction icon={nested ? 'back' : 'close'} press={close} {...props} />;
  return <View className="flex-row items-center gap-3">
    {nested && action}
    <Text accessibilityRole="header" className={props.overlay ? 'flex-1 text-osd text-xl font-semibold' : 'flex-1 text-ink text-2xl font-semibold'}
      numberOfLines={props.overlay ? 2 : undefined}>{title}</Text>
    {!nested && action}
  </View>;
}

export function CatalogTabs<T extends string>({ items, selected, label, select }: {
  items: readonly T[]; selected?: T; label(item: T): string; select(item: T): void;
}) {
  return <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }}
    contentContainerStyle={{ ...actionListContent, alignItems: 'center' }}>
    {items.map(item => <Action rail key={item} label={label(item)} selected={item === selected} press={() => select(item)} />)}
  </ScrollView>;
}

export function ConfirmationDialog({ title, children, ...actions }: ComponentProps<typeof ConfirmationActions> & {
  title: string; children?: ReactNode;
}) {
  return <Modal transparent onRequestClose={actions.cancel}>
    <View className="flex-1 items-center justify-center bg-black/70">
      <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
        style={{ width: '50%', padding: 28, gap: 16, backgroundColor: '#141416', borderRadius: 24 }}>
        <Text accessibilityRole="header" className="text-ink text-xl" numberOfLines={3}>{title}</Text>
        {children}
        <ConfirmationActions {...actions} />
      </TVFocusGuideView>
    </View>
  </Modal>;
}

// A modal has its own focus environment. Its initial focus can be chosen by
// geometry before preferred focus reaches it, including on a second opening.
export function ConfirmationActions({ label, cancelLabel, cancel, confirm, busy }: {
  label: string; cancelLabel?: string; cancel(): void; confirm(): void; busy?: boolean;
}) {
  const t = useMessages();
  const [entered, setEntered] = useState(false);
  return <>
    <Action label={cancelLabel ?? t('common:cancel')} preferred={!entered} disabled={busy} onFocus={() => setEntered(true)} press={cancel} />
    <Action label={label} focusable={entered} disabled={busy} press={confirm} />
  </>;
}

// Scroll views reveal the pressable's bounds, excluding any outline drawn outside them.
const ringGap = 4;
const gutter = ringGap + tv.focusRingWidth;
export const focusBounds = { padding: gutter, margin: -gutter };
export const actionListContent = { gap: 12, padding: gutter + 2 };

const styles = StyleSheet.create({
  label: { fontSize: tv.typography.buttonLabel.fontSizePx, lineHeight: Math.ceil(tv.typography.buttonLabel.lineHeight * tv.typography.buttonLabel.fontSizePx), flexShrink: 1 },
  button: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, paddingVertical: 8, paddingHorizontal: 18, borderWidth: 2, borderRadius: 28, borderColor: "transparent", backgroundColor: colors.dark.surfaceHover },
  iconBox: { width: 52, height: 52, flexShrink: 0 },
  iconFace: { paddingHorizontal: 0, paddingVertical: 0, borderRadius: 26 },
  overlayFace: { backgroundColor: osdControl },
  tab: { paddingHorizontal: 10 },
  focused: { outlineColor: tv.focusRingColor, outlineOffset: ringGap, outlineWidth: tv.focusRingWidth },
  primary: { backgroundColor: "#ffffff", borderRadius: 999 },
  primaryFocused: { outlineColor: tv.focusRingColor, outlineOffset: ringGap, outlineWidth: tv.focusRingWidth, backgroundColor: colors.primaryHover },
  light: { backgroundColor: "#ebebed" },
  lightPrimary: { backgroundColor: "#1d1d1f" },
  lightFocus: { borderColor: "#1d1d1f", backgroundColor: "#dfdfe3" },
  lightPrimaryFocus: { borderColor: "#0a0a0a", backgroundColor: "#333336" },
  toggleRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  track: { width: 44, height: 26, borderWidth: 1, borderColor: "#858585", borderRadius: 13, padding: 1, justifyContent: "center" },
  trackOn: { alignItems: "flex-end", backgroundColor: "#ffffff" },
  thumb: { width: 22, height: 22, borderRadius: 11, backgroundColor: "#ffffff" },
  darkThumb: { backgroundColor: "#1d1d1f" },
  tabular: { fontVariant: ["tabular-nums"] },
});

export function Action({ ref, icon, iconOnly, label, accessibilityLabel, description, option, rail, press, onFocus, onBlur, onLayout, nextFocusUp, nextFocusDown, preferred = false, focusable = true, overlay = false, selected, primary = !!selected, checked, multiple, tabularNums = false, light = false, toggle = false, disabled = false, pending = false }: {
  iconOnly?: boolean;
  pending?: boolean;
  selected?: boolean;
  ref?: Ref<PressableInstance>; icon?: ActionIcon; label: string; accessibilityLabel?: string; description?: string; option?: boolean; rail?: boolean; press: () => void; preferred?: boolean; overlay?: boolean; checked?: boolean;
  tabularNums?: boolean; onFocus?: () => void; onBlur?: () => void; primary?: boolean; nextFocusUp?: number; nextFocusDown?: number;
  onLayout?: (event: LayoutChangeEvent) => void;
  light?: boolean; toggle?: boolean; multiple?: boolean; disabled?: boolean; focusable?: boolean;
}) {
  const active = useContext(TVControlsActive);
  const glyph = checked && !toggle && !iconOnly ? "check" : icon;
  const ink = light ? (primary ? colors.primary : colors.light.ink) : primary ? colors.onPrimary : overlay ? colors.dark.inkOsd : colors.dark.ink;
  return <Pressable ref={ref} accessibilityRole={selected !== undefined ? 'tab' : toggle ? "switch" : checked === undefined ? "button" : multiple ? "checkbox" : "radio"} accessibilityLabel={accessibilityLabel ?? label} accessibilityHint={description}
    focusable={active && focusable && !disabled} disabled={!active || disabled} accessibilityState={{ checked, selected, disabled: disabled || pending, busy: pending }} hasTVPreferredFocus={active && preferred && !disabled}
    nextFocusUp={nextFocusUp} nextFocusDown={nextFocusDown} onLayout={onLayout} onFocus={active ? onFocus : undefined} onBlur={onBlur} onPress={active && !pending ? press : undefined}
    style={iconOnly ? styles.iconBox : rail ? focusBounds : undefined}>
    {({ focused }) => <View style={[styles.button, selected !== undefined && styles.tab, iconOnly && styles.iconBox, iconOnly && styles.iconFace,
      iconOnly && overlay && styles.overlayFace, light && styles.light, primary && (light ? styles.lightPrimary : styles.primary),
      focused && (light ? (primary ? styles.lightPrimaryFocus : styles.lightFocus) : (primary ? styles.primaryFocused : styles.focused)),
      toggle && !iconOnly && styles.toggleRow, option && { minHeight: 64, justifyContent: "flex-start" }, disabled && { opacity: 0.4 }]}>
      {glyph && <ActionGlyph name={glyph} color={ink} overlay={overlay} size={glyph === "check" && !iconOnly ? 24 : 32} />}
      {!iconOnly && <Text numberOfLines={checked === undefined ? undefined : toggle ? 2 : 1} style={[styles.label, tabularNums && styles.tabular]}
        className={light ? (primary ? "text-white text-lg font-semibold" : "text-black text-lg font-semibold")
          : primary ? "text-black text-lg font-semibold" : overlay ? "text-osd text-lg font-semibold" : "text-ink text-lg font-semibold"}>
        {label}{description ? <Text style={{ fontWeight: "400", color: light ? colors.light.inkSecondary : tv.colors.inkSecondary }}>{"\n" + description}</Text> : null}
      </Text>}
      {toggle && !iconOnly && <View accessible={false} style={[styles.track, checked && styles.trackOn, light && checked && styles.lightPrimary]}>
        <View style={[styles.thumb, !light && checked && styles.darkThumb, light && !checked && styles.darkThumb]} />
      </View>}
    </View>}
  </Pressable>;
}
