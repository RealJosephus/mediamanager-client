import { invoke } from '@tauri-apps/api/core';
import type { SubtitleCommand } from '../../tauri/playback/tracks';

export function controlSubtitles(revision: number, command: SubtitleCommand) {
  return invoke<number>('subtitle_control', { revision, request: JSON.stringify(command) });
}
