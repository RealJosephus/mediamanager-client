export async function chooseTrack(group, name) {
  await group.getByRole('button', { expanded: false }).click();
  await group.getByRole('option', { name, exact: true }).click();
}

export async function outputTone(page, frequency) {
  return page.evaluate(async wanted => {
    let output = window.AVPlayer?.Instances.map(player => player.getAudioOutputNode()).find(Boolean);
    if (!output) {
      const video = document.querySelector('.surface video');
      if (!video.testAudioOutput) {
        const context = new AudioContext();
        video.testLoads = 0;
        video.addEventListener('loadstart', () => { video.testLoads++; });
        video.testAudioOutput = context.createMediaElementSource(video);
        video.testAudioOutput.connect(context.destination);
        video.addEventListener('emptied', () => {
          if (!video.hasAttribute('src')) void context.close();
        });
      }
      output = video.testAudioOutput;
      await output.context.resume();
    }
    const analyser = output.context.createAnalyser();
    analyser.fftSize = 4096; analyser.smoothingTimeConstant = 0;
    const bins = new Float32Array(analyser.frequencyBinCount);
    try {
      output.connect(analyser);
      const until = performance.now() + 5000;
      let matches = 0, loudest = -Infinity, observed = 0;
      while (performance.now() < until) {
        analyser.getFloatFrequencyData(bins);
        const peak = bins.indexOf(Math.max(...bins));
        const hz = peak * output.context.sampleRate / analyser.fftSize;
        if (bins[peak] > loudest) { loudest = bins[peak]; observed = hz; }
        matches = bins[peak] > -75 && Math.abs(hz - wanted) < 20 ? matches + 1 : 0;
        if (matches >= 4) return hz;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const video = document.querySelector('.surface video');
      throw Error('The selected output did not reach ' + wanted + ' Hz ' + JSON.stringify({
        observed, loudest, state: output.context.state, time: video?.currentTime, paused: video?.paused,
        ready: video?.readyState, reloads: video?.testLoads, buffered: video?.buffered.length, seekable: video?.seekable.length,
        seeking: video?.seeking, enabled: Array.from(video?.audioTracks ?? [], track => track.enabled),
      }));
    } finally { output.disconnect(analyser); analyser.disconnect(); }
  }, frequency);
}
