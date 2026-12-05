export async function measureManagedPlayback(container, button, report) {
  const player = new AVPlayer({ container, checkUseMSE: () => true, wasmBaseUrl: location.origin });
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  const events = report.events = [];
  let url, source, video, frameHandle, timeout;
  report.updates = 0;
  URL.createObjectURL = function(object) {
    const value = create.call(this, object);
    if (object instanceof ManagedMediaSource) {
      source = object; url = value;
      for (const name of ['sourceopen', 'startstreaming', 'endstreaming', 'sourceended', 'sourceclose']) {
        source.addEventListener(name, () => { if (!events.includes(name)) events.push(name); });
      }
      const add = source.addSourceBuffer.bind(source);
      source.addSourceBuffer = type => {
        const buffer = add(type);
        buffer.addEventListener('updateend', () => report.updates++);
        buffer.addEventListener('bufferedchange', () => { if (!events.includes('bufferedchange')) events.push('bufferedchange'); });
        return buffer;
      };
    }
    return value;
  };
  URL.revokeObjectURL = function(value) {
    if (value === url) report.revoked = true;
    revoke.call(this, value);
  };
  function observeVideo(event) {
    if (!(event.target instanceof HTMLVideoElement)) return;
    video = event.target;
    frameHandle = video.requestVideoFrameCallback((_, frame) => { report.frame = [frame.width, frame.height]; });
  }
  container.addEventListener('loadedmetadata', observeVideo, true);
  function bounded(operation, label) {
    return Promise.race([operation, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(Error('Timed out during ' + label)), 20000);
    })]).finally(() => clearTimeout(timeout));
  }
  try {
    const response = await fetch('/movie.mp4?managed');
    if (!response.ok) throw Error('Cannot read the managed playback fixture: ' + response.status);
    await bounded(player.load(new File([await response.blob()], 'movie.mp4', { type: 'video/mp4' })), 'local file loading');
    const started = new Promise((resolve, reject) => button.addEventListener('click', () => {
      button.disabled = true;
      bounded(player.play({ video: true, audio: false, subtitle: false }), 'managed playback startup').then(resolve, reject);
    }, { once: true }));
    button.textContent = 'Play managed video'; button.disabled = false;
    await started;
    const until = performance.now() + 12000;
    while ((!report.frame || !(video?.currentTime > 0.1) || !events.includes('bufferedchange')) && performance.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    report.managed = player.isMSE() && source instanceof ManagedMediaSource;
    report.localSource = !!url && video?.currentSrc === url;
    report.remoteDisabled = video?.disableRemotePlayback;
  } finally {
    video ??= container.querySelector('video');
    report.time = video?.currentTime; report.ready = video?.readyState; report.visible = document.visibilityState;
    report.buffered = video && Array.from({ length: video.buffered.length }, (_, i) => [video.buffered.start(i), video.buffered.end(i)]);
    if (frameHandle !== undefined) video.cancelVideoFrameCallback(frameHandle);
    container.removeEventListener('loadedmetadata', observeVideo, true);
    try { await bounded(player.destroy(), 'managed source disposal'); }
    finally {
      URL.createObjectURL = create; URL.revokeObjectURL = revoke;
      report.released = !AVPlayer.Instances.includes(player) && !container.querySelector('video');
      // Let WebKit deliver any unhandled rejection from an in-flight packet read during disposal.
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}
