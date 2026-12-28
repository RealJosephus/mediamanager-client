import type { DocumentSubtitle } from './document-text.ts';
import { documentCueAt } from './document-text.ts';
import { openTx3g, timedTextHeader, type TimedTextLayout } from './timed-text.ts';
import { openTtml } from './ttml.ts';

interface Sample {
  time: number;
  duration: number;
  offset?: number;
  data: Uint8Array;
}

export type ReadDocuments = (generation: number) => {
  generation: number;
  format: 'tx3g' | 'ttml';
  packets: Sample[];
  header?: Uint8Array;
  layout?: TimedTextLayout;
  invalid: boolean;
  preroll?: boolean;
  ended: boolean;
} | null;

interface Frame extends Sample {
  id: number;
  content?: DocumentSubtitle;
  pending?: boolean;
  failed?: boolean;
}

/** Keep raw packets until the picture clock reaches them. A segment can
 * contain many timed regions, but only two compiled documents are needed
 * for a handover. Never stall a replacement seek behind an earlier XML parse. */
export function documentSamples(read: ReadDocuments, signal: AbortSignal, invalidate: () => void) {
  let generation = -1, preroll = false, force = false;
  let description: ReturnType<typeof timedTextHeader> | undefined, layout: TimedTextLayout | undefined;
  let sequence = 0, bytes = 0, prior: Frame | undefined;
  const samples: Frame[] = [], times: number[] = [];
  function drop() {
    const sample = samples.shift()!;
    times.shift();
    bytes -= sample.data.length;
    sample.content = undefined;
    if (sample === prior) prior = undefined;
  }
  function compile(sample: Frame) {
    if (sample.content || sample.pending || sample.failed) return;
    if (description && layout) {
      sample.content = openTx3g(sample.data, description, layout, sample.duration);
      return;
    }
    const token = generation;
    sample.pending = true;
    const valid = () => !signal.aborted && token === generation && samples.includes(sample);
    const file = new File([sample.data.slice()], 'segment.ttml');
    void openTtml(file, signal).then(content => {
      if (!valid()) return;
      sample.content = content;
      sample.pending = false;
      invalidate();
    }, () => {
      if (!valid()) return;
      sample.failed = true;
      sample.pending = false;
      invalidate();
    });
  }
  function pull(time: number) {
    if (!force && !preroll && (samples.length >= 512 || bytes >= 32 * 1024 * 1024 || times.at(-1)! > time + 30000)) return;
    force = false;
    const update = read(generation);
    if (!update) return;
    if (update.invalid) throw Error('Invalid timed text packets');
    if (update.generation !== generation) {
      generation = update.generation;
      bytes = 0;
      samples.length = times.length = 0;
      prior = undefined;
      description = layout = undefined;
      if (update.format === 'tx3g') {
        if (!update.header || !update.layout) throw Error('Missing timed text description');
        description = timedTextHeader(update.header);
        layout = update.layout;
      }
    }
    preroll = !!update.preroll;
    for (const packet of update.packets) {
      if (!Number.isSafeInteger(packet.time) || !Number.isSafeInteger(packet.duration) || packet.duration < 0 ||
          packet.offset !== undefined && !Number.isSafeInteger(packet.offset) || packet.data.length > 16 * 1024 * 1024) {
        throw Error('Invalid document sample');
      }
      const at = documentCueAt(times, packet.time);
      const sample = { ...packet, id: ++sequence };
      if (times[at] === packet.time) {
        bytes -= samples[at]!.data.length;
        samples[at] = sample;
      } else {
        times.splice(at + 1, 0, packet.time);
        samples.splice(at + 1, 0, sample);
      }
      bytes += packet.data.length;
      while (times.length > 1 && times[1]! <= time && (bytes > 32 * 1024 * 1024 || times.length > 512)) drop();
      if (bytes > 64 * 1024 * 1024 || samples.length > 2048) throw Error('Excessive document lookahead');
    }
  }
  return {
    resume() { force = true; },
    current(time: number) {
      while (times.length > 1 && times[1]! <= time - 1000) drop();
      pull(time);
      if (preroll) return;
      const at = documentCueAt(times, time);
      const sample = samples[at];
      if (!sample || (sample.duration && time >= sample.time + sample.duration)) return;
      if (prior !== sample) {
        if (prior) prior.content = undefined;
        prior = sample;
      }
      compile(sample);
      if (sample.failed) throw Error('Invalid timed text document');
      const next = samples[at + 1];
      if (next && !description && next.time <= time + 1000) compile(next);
      if (!sample.content) return;
      return { doc: sample.content, origin: description ? sample.time : sample.offset ?? 0, id: sample.id, start: sample.time };
    },
  };
}
