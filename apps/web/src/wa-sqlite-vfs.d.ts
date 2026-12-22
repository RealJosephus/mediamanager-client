declare module '@journeyapps/wa-sqlite/src/examples/OPFSCoopSyncVFS.js' {
  export const OPFSCoopSyncVFS: {
    create(name: string, module: unknown, options?: { getRoot(): Promise<FileSystemDirectoryHandle> }):
      Promise<Parameters<ReturnType<typeof import('@journeyapps/wa-sqlite').Factory>['vfs_register']>[0]
        & { releaseIdleHandles(): void }>;
  };
}
