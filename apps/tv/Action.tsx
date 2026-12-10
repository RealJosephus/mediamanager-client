import type { Ref } from "react";
import { Pressable, StyleSheet, Text, type PressableInstance } from "react-native";

const styles = StyleSheet.create({
  button: { paddingVertical: 8, paddingHorizontal: 18, borderWidth: 2, borderRadius: 28, borderColor: "transparent", backgroundColor: "#242426" },
  focused: { borderColor: "#ffffff" },
  primary: { backgroundColor: "#ffffff", borderRadius: 999 },
  primaryFocused: { borderColor: "#ffffff", backgroundColor: "#e5e5ea" },
  tabular: { fontVariant: ["tabular-nums"] },
});

export function Action({ ref, label, press, onFocus, onBlur, nextFocusDown, preferred = false, overlay = false, primary = false, checked, tabularNums = false }: {
  ref?: Ref<PressableInstance>; label: string; press: () => void; preferred?: boolean; overlay?: boolean; checked?: boolean;
  tabularNums?: boolean; onFocus?: () => void; onBlur?: () => void; primary?: boolean; nextFocusDown?: number;
}) {
  return <Pressable ref={ref} accessibilityRole={checked === undefined ? "button" : "radio"} accessibilityLabel={label}
    accessibilityState={checked === undefined ? undefined : { checked }} hasTVPreferredFocus={preferred}
    nextFocusDown={nextFocusDown} onFocus={onFocus} onBlur={onBlur} onPress={press}
    style={({ focused }) => [styles.button, primary && styles.primary, focused && (primary ? styles.primaryFocused : styles.focused)]}>
    <Text numberOfLines={checked === undefined ? undefined : 1} style={tabularNums ? styles.tabular : undefined}
      className={primary ? "text-black text-lg font-semibold" : overlay ? "text-osd text-lg font-semibold" : "text-ink text-lg font-semibold"}>
      {checked ? "✓ " : ""}{label}
    </Text>
  </Pressable>;
}
