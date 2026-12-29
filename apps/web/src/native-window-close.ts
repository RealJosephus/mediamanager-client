const closing = new Set<Promise<void>>();

// A retiring source may already have left the React tree when the OS asks
// to close the window. Keep it in the same drain as the visible player.
export function trackLibraryClose(done: Promise<void>) {
  closing.add(done);
  const release = () => { closing.delete(done); };
  void done.then(release, release);
}

export async function connectDesktopClose(unmount: () => void) {
  const { Channel, invoke } = await import('@tauri-apps/api/core');
  const channel = new Channel<void>();
  channel.onmessage = () => {
    void Promise.resolve().then(unmount).finally(async () => {
      while (closing.size) await Promise.allSettled([...closing]);
      await invoke('finish_window_close');
    }).catch(() => {});
  };
  await invoke('watch_window_close', { channel });
}
