import assert from 'node:assert/strict';
import { PNG } from 'pngjs';

/** Observe the same two paused layers before and after the player's placement.
 * The worker-owned ASS surfaces cannot be read with getImageData. Isolate
 * their browser-composited pixels on black, without changing either decoder. */
export async function compareEmbeddedPair(t, page, path, kinds, inside = false, display) {
  const slots = ['canvas[data-subtitle-slot="0"]', 'canvas[data-subtitle-slot="1"]'];
  const geometry = () => page.evaluate(selectors => selectors.map(selector => {
    const node = document.querySelector(selector);
    if (!node) return null;
    const [x, y = 0] = node.style.translate.split(' ').map(value => parseFloat(value));
    return [x, y];
  }), slots);
  await page.waitForFunction(({ slots, kinds, inside }) => {
    const offsets = [];
    for (const [i, selector] of slots.entries()) {
      const node = document.querySelector(selector);
      if (!node || node.hidden || !node.width || !node.height || !node.style.translate) return false;
      if (node.classList.contains('JASSUB') !== (kinds[i] === 'ASS')) return false;
      if (kinds[i] !== 'ASS') {
        const context = node.getContext('2d');
        const center = context.getImageData(node.width >> 1, node.height >> 1, 1, 1).data[3];
        if (inside ? center || !context.getImageData(2, 2, 1, 1).data[3] : !center) return false;
      }
      offsets.push(parseFloat(node.style.translate.split(' ')[1] ?? '0'));
    }
    return inside ? offsets.every(y => y === 0) : Math.abs(offsets[0] - offsets[1]) > 1;
  }, { slots, kinds, inside }, { timeout: 12500 });
  const offsets = await geometry();
  assert.equal(await page.locator('[data-subtitle-collision]').count(), 0);
  const [width, height, density] = await page.evaluate(() =>
    [Math.round(innerWidth * devicePixelRatio), Math.round(innerHeight * devicePixelRatio), devicePixelRatio]);
  const read = async slot => {
    const selector = slot === undefined ? slots.join(',') : slots[slot];
    const style = [
      'html,body,dialog::backdrop{background:#000!important}',
      'body *{visibility:hidden!important}',
      selector + '{visibility:visible!important;' + (slot === undefined ? '' : 'translate:none!important;') + '}',
    ].join('');
    // Ink geometry arrives from the ASS worker before its canvas has
    // necessarily been committed to the compositor. Allow a full frame
    // with the requested layers visible before capturing the surface.
    const override = await page.addStyleTag({ content: style });
    let image;
    try {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      // Playwright's own CDP session clips against the context's original
      // density. Capture the full surface in the session that moved it.
      image = PNG.sync.read(display ? Buffer.from((await display.send('Page.captureScreenshot', {
        format: 'png', fromSurface: true, captureBeyondViewport: false,
      })).data, 'base64') : await page.screenshot());
    } finally { await override.evaluate(node => node.remove()); }
    assert.deepEqual([image.width, image.height], [width, height]);
    const ink = new Map();
    for (let i = 0; i < width * height; i++) {
      const rgba = image.data.readUInt32BE(i * 4);
      if (rgba >>> 8) ink.set(i, rgba);
    }
    assert.ok(ink.size > 200 && ink.size < width * height / 2, 'Expected a visible caption on black ' +
      JSON.stringify({ path, kinds, inside, slot, pixels: ink.size, width, height, density, offsets }));
    return ink;
  };
  const primary = await read(0), secondary = await read(1);
  let intersection = 0;
  for (const point of primary.keys()) if (secondary.has(point)) intersection++;
  if (inside) {
    assert.deepEqual(offsets, [[0, 0], [0, 0]], 'Transparent space within a frame must remain usable');
    assert.equal(intersection, 0);
    let left = width, top = height, right = 0, bottom = 0;
    for (const point of secondary.keys()) {
      const x = point % width, y = Math.floor(point / width);
      left = Math.min(left, x); top = Math.min(top, y);
      right = Math.max(right, x); bottom = Math.max(bottom, y);
    }
    for (const point of primary.keys()) {
      const x = point % width, y = Math.floor(point / width);
      assert.ok(x > left && x < right && y > top && y < bottom, 'Expected text within the bitmap frame');
    }
  } else assert.ok(intersection > 100, 'The unshifted subtitle pair must visibly overlap');
  const composed = await read();
  assert.deepEqual(await geometry(), offsets, 'A paused subtitle moved between captures');
  const seen = new Set();
  for (const [slot, single] of [primary, secondary].entries()) {
    const [dx, dy] = offsets[slot].map(css => {
      const pixels = css * density;
      assert.ok(Math.abs(pixels - Math.round(pixels)) < 0.001,
        'Expected whole display pixels for ' + JSON.stringify({ path, kinds, density, offsets }));
      return Math.round(pixels);
    });
    for (const [point, rgba] of single) {
      const x = point % width + dx, y = Math.floor(point / width) + dy;
      assert.ok(x >= 0 && x < width && y >= 0 && y < height, 'Caption clipped at the viewport edge');
      const placed = y * width + x;
      assert.ok(!seen.has(placed), 'Overlapping subtitle pixels after placement');
      assert.equal(composed.get(placed), rgba, 'Changed subtitle colour at ' + placed);
      seen.add(placed);
    }
  }
  assert.equal(composed.size, seen.size);
  t.diagnostic(JSON.stringify({ path, kinds, inside, density, intersection, offsets, pixels: composed.size, workers: page.workers().length }));
}
