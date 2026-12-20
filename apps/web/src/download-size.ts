export function formatBytes(bytes: number, locale: string) {
  const unit = bytes >= 1e9 ? 'gigabyte' : bytes >= 1e6 ? 'megabyte' : bytes >= 1e3 ? 'kilobyte' : 'byte';
  const scale = { gigabyte: 1e9, megabyte: 1e6, kilobyte: 1e3, byte: 1 }[unit];
  return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: unit === 'byte' ? 'long' : 'short',
    maximumFractionDigits: 1 }).format(bytes / scale);
}

export function formatTransferSize(bytes: number, total: number | null | undefined, locale: string) {
  const received = formatBytes(bytes, locale);
  return total && bytes < total ? received + ' / ' + formatBytes(total, locale) : received;
}
