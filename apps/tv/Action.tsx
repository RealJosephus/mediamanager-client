import type { Ref } from "react";
import { Pressable, StyleSheet, Text, type PressableInstance } from "react-native";

const styles = StyleSheet.create({
  button: { paddingVertical: 8, paddingHorizontal: 18, borderWidth: 2, borderRadius: 28, borderColor: "transparent", backgroundColor: "#242426" },
  focused: { borderColor: "#ffffff" },
  tabular: { fontVariant: ["tabular-nums"] },
});

export function Action({ ref, label, press, onFocus, preferred = false, overlay = false, checked, tabularNums = false }: {
  ref?: Ref<PressableInstance>; label: string; press: () => void; preferred?: boolean; overlay?: boolean; checked?: boolean;
  tabularNums?: boolean; onFocus?: () => void;
}) {
  return <Pressable ref={ref} accessibilityRole={checked === undefined ? "button" : "radio"} accessibilityLabel={label}
    accessibilityState={checked === undefined ? undefined : { checked }} hasTVPreferredFocus={preferred}
    onFocus={onFocus} onPress={press} style={({ focused }) => [styles.button, focused && styles.focused]}>
    <Text numberOfLines={checked === undefined ? undefined : 1} style={tabularNums ? styles.tabular : undefined}
      className={overlay ? "text-osd text-lg font-semibold" : "text-ink text-lg font-semibold"}>
      {checked ? "✓ " : ""}{label}
    </Text>
  </Pressable>;
}
