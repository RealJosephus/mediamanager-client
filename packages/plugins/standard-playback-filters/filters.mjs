import labels from './labels.json' with { type: 'json' };

export function listPlaybackFilters() {
  return [
    { id: 'oversample', name: 'Oversample', localizedNames: labels.oversample, group: 'Display resampling', localizedGroups: labels.displayResampling, operation: { kind: 'resample', kernel: 'oversample' } },
    { id: 'mitchell', name: 'Mitchell', group: 'Display resampling', localizedGroups: labels.displayResampling, operation: { kind: 'resample', kernel: 'mitchell' } },
    { id: 'hard-bars', name: 'Detect hard black bars', localizedNames: labels.detectHardBlackBars, group: 'Letterbox crop', localizedGroups: labels.letterboxCrop, operation: { kind: 'crop', intervalMs: 450, confirmations: 3 } },
    { id: 'night', name: 'Night listening', localizedNames: labels.nightListening, group: 'Dynamic range compression', localizedGroups: labels.dynamicRangeCompression, operation: {
      kind: 'compressor', thresholdDb: -21, ratio: 4, attackMs: 12, releaseMs: 180,
    } },
    { id: 'speech', name: 'Dialogue presence', localizedNames: labels.dialoguePresence, group: 'Dialogue enhancement', localizedGroups: labels.dialogueEnhancement, operation: {
      kind: 'equalizer', frequencyHz: 2200, q: 0.85, gainDb: 4,
    } },
  ];
}

function symmetricInset(profile, length) {
  const first = profile.findIndex(v => v > 16);
  let last = 0;
  while (last < profile.length && profile[profile.length - 1 - last] <= 16) last++;
  // Reject a fade, an off-centre dark scene, or a single dark edge.
  const bars = Math.min(first, last);
  if (bars < 2 || Math.abs(first - last) > 1 || bars > profile.length * 0.30) return 0;
  const hardEdge = (start, step) => profile[start] >= 36 || profile[start + step] >= 36;
  if (!hardEdge(first, 1) || !hardEdge(profile.length - 1 - last, -1)) return 0;
  // At resolutions beyond the probe limit, keep the half-bin of uncertain picture.
  return length === profile.length ? bars : Math.floor((bars - 0.5) * length / profile.length);
}

export function detectPlaybackCrop(preset, frame) {
  if (preset !== 'hard-bars') throw new Error('Unknown crop preset');
  // Require a visible interior before treating any edge as part of the picture.
  if (!frame.rows.some(v => v >= 56) || !frame.columns.some(v => v >= 56)) return null;
  const x = symmetricInset(frame.columns, frame.width), y = symmetricInset(frame.rows, frame.height);
  return { left: x, right: x, top: y, bottom: y };
}
