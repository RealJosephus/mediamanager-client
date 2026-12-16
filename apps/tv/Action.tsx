import { colors, tvDesignTokens as tv, type IconName } from "@mediamanager/design-tokens";
import { Icon } from "./Icon";
import { createContext, useContext, useState, type Ref } from "react";
import { useMessages } from '@mediamanager/i18n/react';
import { Text } from './LocalizedText';
import { Pressable, StyleSheet, TVFocusGuideView, View, type LayoutChangeEvent, type PressableInstance } from "react-native";

export const TVControlsActive = createContext(true);

export function BackAction({ press, label, preferred, disabled }: {
  press(): void; label?: string; preferred?: boolean; disabled?: boolean;
}) {
  const t = useMessages();
  return <Action icon="back" label={label ?? t('library:musicBack')} press={press} preferred={preferred} disabled={disabled} />;
}

export function LibraryHeading({ title, back, label, preferred }: {
  title: string; back(): void; label?: string; preferred?: boolean;
}) {
  return <TVFocusGuideView autoFocus style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
    <BackAction label={label} press={back} preferred={preferred} />
    <Text accessibilityRole="header" className="flex-1 text-ink text-4xl font-semibold" numberOfLines={1}>{title}</Text>
  </TVFocusGuideView>;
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
export const railFocusBounds = { padding: gutter, margin: -gutter };

const styles = StyleSheet.create({
  label: { fontSize: tv.typography.buttonLabel.fontSizePx, lineHeight: Math.ceil(tv.typography.buttonLabel.lineHeight * tv.typography.buttonLabel.fontSizePx), flexShrink: 1 },
  button: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, paddingVertical: 8, paddingHorizontal: 18, borderWidth: 2, borderRadius: 28, borderColor: "transparent", backgroundColor: colors.dark.surfaceHover },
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

export function Action({ ref, icon, label, accessibilityLabel, description, option, rail, press, onFocus, onBlur, onLayout, nextFocusUp, nextFocusDown, preferred = false, focusable = true, overlay = false, primary = false, checked, multiple, tabularNums = false, light = false, toggle = false, disabled = false }: {
  ref?: Ref<PressableInstance>; icon?: IconName; label: string; accessibilityLabel?: string; description?: string; option?: boolean; rail?: boolean; press: () => void; preferred?: boolean; overlay?: boolean; checked?: boolean;
  tabularNums?: boolean; onFocus?: () => void; onBlur?: () => void; primary?: boolean; nextFocusUp?: number; nextFocusDown?: number;
  onLayout?: (event: LayoutChangeEvent) => void;
  light?: boolean; toggle?: boolean; multiple?: boolean; disabled?: boolean; focusable?: boolean;
}) {
  const active = useContext(TVControlsActive);
  const glyph = checked && !toggle ? "check" : icon;
  const ink = light ? (primary ? colors.primary : colors.light.ink) : primary ? colors.onPrimary : overlay ? colors.dark.inkOsd : colors.dark.ink;
  return <Pressable ref={ref} accessibilityRole={toggle ? "switch" : checked === undefined ? "button" : multiple ? "checkbox" : "radio"} accessibilityLabel={accessibilityLabel ?? label} accessibilityHint={description}
    focusable={active && focusable && !disabled} disabled={!active || disabled} accessibilityState={{ checked, disabled }} hasTVPreferredFocus={active && preferred && !disabled}
    nextFocusUp={nextFocusUp} nextFocusDown={nextFocusDown} onLayout={onLayout} onFocus={active ? onFocus : undefined} onBlur={onBlur} onPress={active ? press : undefined}
    style={rail ? railFocusBounds : undefined}>
    {({ focused }) => <View style={[styles.button, light && styles.light, primary && (light ? styles.lightPrimary : styles.primary),
      focused && (light ? (primary ? styles.lightPrimaryFocus : styles.lightFocus) : (primary ? styles.primaryFocused : styles.focused)),
      toggle && styles.toggleRow, option && { minHeight: 64, justifyContent: "flex-start" }, disabled && { opacity: 0.4 }]}>
      {glyph && <Icon name={glyph} color={ink} size={glyph === "check" ? 24 : 32} />}
      <Text numberOfLines={checked === undefined ? undefined : 1} style={[styles.label, tabularNums && styles.tabular]}
        className={light ? (primary ? "text-white text-lg font-semibold" : "text-black text-lg font-semibold")
          : primary ? "text-black text-lg font-semibold" : overlay ? "text-osd text-lg font-semibold" : "text-ink text-lg font-semibold"}>
        {label}{description ? <Text style={{ fontWeight: "400", color: light ? colors.light.inkSecondary : tv.colors.inkSecondary }}>{"\n" + description}</Text> : null}
      </Text>
      {toggle && <View accessible={false} style={[styles.track, checked && styles.trackOn, light && checked && styles.lightPrimary]}>
        <View style={[styles.thumb, !light && checked && styles.darkThumb, light && !checked && styles.darkThumb]} />
      </View>}
    </View>}
  </Pressable>;
}
