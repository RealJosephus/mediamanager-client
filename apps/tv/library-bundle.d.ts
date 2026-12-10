declare module '@mediamanager/tv-library-bundle' {
  export const sources: import('@mediamanager/host-core').RawDiscoveredPlugin[];
  export const masks: readonly { manifest: unknown; bytecode(): string }[];
  export const danmaku: readonly { manifest: unknown; bytecode(): string }[];
  export const schema: readonly string[];
}
