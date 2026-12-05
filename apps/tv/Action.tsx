import { Pressable, StyleSheet, Text } from "react-native";

const styles = StyleSheet.create({
  button: { paddingVertical: 8, paddingHorizontal: 18, borderWidth: 2, borderRadius: 28, borderColor: "transparent", backgroundColor: "#242426" },
  focused: { borderColor: "#ffffff" },
});

export function Action({ label, press, preferred = false, overlay = false }: { label: string; press: () => void; preferred?: boolean; overlay?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} hasTVPreferredFocus={preferred}
    onPress={press} style={({ focused }) => [styles.button, focused && styles.focused]}>
    <Text className={overlay ? "text-osd text-lg font-semibold" : "text-ink text-lg font-semibold"}>{label}</Text>
  </Pressable>;
}
