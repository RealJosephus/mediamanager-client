export const ioEnd = -(1 << 20);
export const ioInvalidOperation = ioEnd + 2;
export const ioNetworkError = ioEnd + 3;
export const ioAbort = ioEnd + 4;

interface Output {
  length: number;
  set(bytes: Uint8Array, offset?: number): void;
}

export interface SeekableMediaInput {
  readonly ext: string;
  readonly flags: number;
  readonly minBuffer: number;
  open(): Promise<number>;
  read(buffer: Output): Promise<number>;
  seek(position: bigint): Promise<number>;
  size(): Promise<bigint>;
  stop(): Promise<void>;
}

export type FileInputConstructor = new () => Pick<SeekableMediaInput, 'read' | 'seek' | 'stop'> & {
  open(info: { file: File }): Promise<number>;
};

/** Bare files get a ten-packet demux queue. On a paused recording that can
 * strand the next broadcast clear behind video packets. Use the same timed
 * prefetch as remote playback, with the engine's local file reader. */
export function broadcastRecording(file: File, Base: new () => object, Reader: FileInputConstructor,
  signal: AbortSignal): SeekableMediaInput | undefined {
  const ext = /\.(ts|mts|m2ts|ssif)$/i.exec(file.name)?.[1]?.toLowerCase();
  if (!ext) return;
  const size = BigInt(file.size);
  return new class extends Base {
    #reader?: InstanceType<FileInputConstructor>;
    #stopped = false;
    get ext() { return ext!; }
    get flags() { return 0; }
    get minBuffer() { return 4; }
    async open() { return this.seek(0n); }
    async size() { return size; }
    async seek(position: bigint) {
      if (signal.aborted || this.#stopped) return ioAbort;
      if (position < 0n || position > size) return ioInvalidOperation;
      // FileIOLoader advances its cursor after the asynchronous slice read.
      // Do not share that cursor with a seek which overtook the read.
      const previous = this.#reader;
      const reader = this.#reader = new Reader();
      await previous?.stop();
      if (reader !== this.#reader || signal.aborted) return ioAbort;
      const opened = await reader.open({ file });
      if (reader !== this.#reader || signal.aborted) return ioAbort;
      if (opened < 0 || !position) return opened;
      const result = await reader.seek(position);
      return reader === this.#reader && !signal.aborted ? result : ioAbort;
    }
    async read(output: Output) {
      const reader = this.#reader;
      if (!reader || signal.aborted) return ioAbort;
      const current = () => this.#reader === reader && !signal.aborted;
      const count = await reader.read({ length: output.length, set(bytes, offset) {
        if (current()) output.set(bytes, offset);
      } });
      return current() ? count : ioAbort;
    }
    async stop() {
      this.#stopped = true;
      const reader = this.#reader;
      this.#reader = undefined;
      await reader?.stop();
    }
  }();
}
