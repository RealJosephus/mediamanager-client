declare module '@mediamanager/tv-library-bundle' {
  interface Program { manifest: unknown; bytecode(): string }
  export const playbackFilters: readonly Program[];
  export const sources: readonly Program[];
  export const shaders: readonly Program[];
  export const masks: readonly Program[];
  export const danmaku: readonly Program[];
  export const schema: readonly string[];
}
