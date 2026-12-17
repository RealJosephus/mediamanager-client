export function moved<T>(items: readonly T[], index: number, to: number) {
  const values = [...items];
  if (index >= 0 && index < values.length && to >= 0 && to < values.length) values.splice(to, 0, ...values.splice(index, 1));
  return values;
}
