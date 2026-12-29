/** Keep a real libmedia session at its last frame while its next seek is
 * outstanding. Cancel the outstanding command once the player is closed. */
export async function holdSeekToStart(page) {
  await page.evaluate(() => {
    const engine = window.AVPlayer.Instances[0], { seek } = engine;
    engine.seek = function (...args) {
      if (Number(args[0]) !== 0) return seek.apply(this, args);
      engine.seek = seek;
      return new Promise((_, reject) => {
        window.cancelPendingSeek = () => reject(new DOMException('Player closed', 'AbortError'));
      });
    };
  });
  await page.locator('input[aria-label="Seek"]').press('Home');
  await page.waitForFunction(() => !!window.cancelPendingSeek && Number(document.querySelector('input[aria-label="Seek"]')?.value) === 0);
  return () => page.evaluate(() => {
    window.cancelPendingSeek();
    delete window.cancelPendingSeek;
  });
}

export async function transportReachable(page) {
  return page.locator('.stage .controls button:visible').evaluateAll(nodes => {
    const buttons = nodes.filter(node => !node.closest('[aria-hidden=true]'));
    return buttons.length > 0 && buttons.every(node => {
      const box = node.getBoundingClientRect();
      return box.width >= 44 && box.height >= 44 && box.top >= 0 && box.bottom <= innerHeight &&
        node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
  });
}

export function videoBack(page) {
  return page.locator('.detail-sheet[open] .library-detail-actions').getByRole('button', { name: 'Back to details', exact: true });
}

export function attachController() {
  const pad = { mapping: 'standard', index: 0, connected: true, axes: [0, 0],
    buttons: Array.from({ length: 16 }, () => ({ pressed: false })) };
  Object.defineProperty(navigator, 'getGamepads', { value: () => [pad] });
  const tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  window.pressPad = async key => {
    if (typeof key === 'number') pad.buttons[key].pressed = true;
    else pad.axes = key;
    window.dispatchEvent(new Event('gamepadconnected'));
    await tick();
    pad.axes = [0, 0];
    pad.buttons.forEach(button => { button.pressed = false; });
    await tick();
  };
}

export async function chooseTrack(group, name, menu) {
  // A subtitle fieldset has two track selectors followed by layout controls.
  // Existing callers operate on the first (primary) selector.
  const buttons = group.getByRole('button', { expanded: false, name: menu });
  await (menu ? buttons : buttons.first()).click();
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
        ready: video?.readyState, reloads: video?.testLoads, seekable: video?.seekable.length,
        buffered: video && Array.from({ length: video.buffered.length }, (_, i) => [video.buffered.start(i), video.buffered.end(i)]),
        seeking: video?.seeking, enabled: Array.from(video?.audioTracks ?? [], track => track.enabled),
      }));
    } finally { output.disconnect(analyser); analyser.disconnect(); }
  }, frequency);
}

export async function closePanel(page) {
  const panel = page.locator('[data-player-drawer="open"]');
  if (!await panel.count()) return;
  const drawer = await panel.elementHandle();
  try {
    const parent = panel.getByRole('button', { name: 'All playback controls' });
    if (await parent.isVisible()) await parent.click();
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    // The drawer can still cover video pixels during its exit transition.
    await drawer.waitForElementState('hidden');
  } finally { await drawer.dispose(); }
}

export async function openPanel(page, group) {
  const current = page.locator('[data-player-drawer="open"]');
  const target = current.locator('[data-group="' + group + '"]:not([hidden])');
  if (await target.isVisible()) return;
  if (await current.isVisible() && !await current.locator('.player-directory').isVisible()) {
    const parent = current.getByRole('button', { name: 'All playback controls' });
    if (await parent.isVisible()) await parent.click();
    else await closePanel(page);
  }
  const control = key => page.locator(':is(.player-strip, .transport-menus) [data-panel="' + key + '"]');
  if (!await current.isVisible() || await control(group).isVisible()) {
    await control(['effects', 'chapterList'].includes(group) ? 'settings' : group).waitFor({ state: 'attached' });
    const direct = await control(group).isVisible();
    const button = control(direct ? group : 'settings');
    await button.focus();
    await button.click();
    if (direct) { await target.waitFor(); return; }
  }
  if (group !== 'settings') await current.locator('[data-go="' + group + '"]').click();
  await target.waitFor();
}

export async function toggleStats(page) {
  await openPanel(page, 'settings');
  await page.getByRole('switch', { name: 'Playback statistics' }).click();
  await closePanel(page);
}
