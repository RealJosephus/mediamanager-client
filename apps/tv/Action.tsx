import type { Ref } from "react";
import { Pressable, StyleSheet, Text, View, type PressableInstance } from "react-native";

const styles = StyleSheet.create({
  button: { paddingVertical: 8, paddingHorizontal: 18, borderWidth: 2, borderRadius: 28, borderColor: "transparent", backgroundColor: "#242426" },
  focused: { borderColor: "#ffffff" },
  primary: { backgroundColor: "#ffffff", borderRadius: 999 },
  primaryFocused: { borderColor: "#ffffff", backgroundColor: "#e5e5ea" },
  light: { backgroundColor: "#ebebed" },
  lightPrimary: { backgroundColor: "#1d1d1f" },
  lightFocus: { borderColor: "#1d1d1f", backgroundColor: "#dfdfe3" },
  lightPrimaryFocus: { borderColor: "#0a0a0a", backgroundColor: "#333336" },
  toggleRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  track: { width: 44, height: 26, borderWidth: 1, borderColor: "#858585", borderRadius: 13, padding: 2, justifyContent: "center" },
  trackOn: { alignItems: "flex-end", backgroundColor: "#ffffff" },
  thumb: { width: 20, height: 20, borderRadius: 10, backgroundColor: "#ffffff" },
  darkThumb: { backgroundColor: "#1d1d1f" },
  tabular: { fontVariant: ["tabular-nums"] },
});

export function Action({ ref, label, press, onFocus, onBlur, nextFocusDown, preferred = false, focusable = true, overlay = false, primary = false, checked, multiple, tabularNums = false, light = false, toggle = false, disabled = false }: {
  ref?: Ref<PressableInstance>; label: string; press: () => void; preferred?: boolean; overlay?: boolean; checked?: boolean;
  tabularNums?: boolean; onFocus?: () => void; onBlur?: () => void; primary?: boolean; nextFocusDown?: number;
  light?: boolean; toggle?: boolean; multiple?: boolean; disabled?: boolean; focusable?: boolean;
}) {
  return <Pressable ref={ref} accessibilityRole={toggle ? "switch" : checked === undefined ? "button" : multiple ? "checkbox" : "radio"} accessibilityLabel={label}
    focusable={focusable && !disabled} disabled={disabled} accessibilityState={{ checked, disabled }} hasTVPreferredFocus={preferred}
    nextFocusDown={nextFocusDown} onFocus={onFocus} onBlur={onBlur} onPress={press}
    style={({ focused }) => [styles.button, light && styles.light, primary && (light ? styles.lightPrimary : styles.primary),
      focused && (light ? (primary ? styles.lightPrimaryFocus : styles.lightFocus) : (primary ? styles.primaryFocused : styles.focused)),
      toggle && styles.toggleRow, disabled && { opacity: 0.4 }]}>
    <Text numberOfLines={checked === undefined ? undefined : 1} style={tabularNums ? styles.tabular : undefined}
      className={light ? (primary ? "text-white text-lg font-semibold" : "text-black text-lg font-semibold")
        : primary ? "text-black text-lg font-semibold" : overlay ? "text-osd text-lg font-semibold" : "text-ink text-lg font-semibold"}>
      {checked && !toggle ? "✓ " : ""}{label}
    </Text>
    {toggle && <View accessible={false} style={[styles.track, checked && styles.trackOn, light && checked && styles.lightPrimary]}>
      <View style={[styles.thumb, !light && checked && styles.darkThumb, light && !checked && styles.darkThumb]} />
    </View>}
  </Pressable>;
}
