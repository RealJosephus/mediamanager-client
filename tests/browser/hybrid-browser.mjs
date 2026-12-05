import { chromium } from 'playwright';

export function observeHybridRuntime(page) {
  const workers = [];
  page.on('worker', worker => workers.push(worker.evaluate(() => self.name).catch(() => null)));
  return async () => ({
    ...await page.evaluate(() => ({
      isolated: crossOriginIsolated,
      sharedHeap: typeof SharedArrayBuffer === 'function' && CHeap.Memory.buffer instanceof SharedArrayBuffer,
      initialPages: CHeap.Config.HEAP_INITIAL,
      maximumPages: CHeap.Config.HEAP_MAXIMUM,
    })),
    workers: await Promise.all(workers),
  });
}

export async function launchHybridBrowser({ channel, headless = true, audible = false } = {}) {
  const browser = await chromium.launch({ channel, headless, ignoreDefaultArgs: audible ? ['--mute-audio'] : [],
    args: ['--enable-automation', ...(audible ? [] : ['--mute-audio']), '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] });
  try {
    const cdp = await browser.newBrowserCDPSession();
    const { gpu } = await cdp.send('SystemInfo.getInfo');
    const { arguments: launch } = await cdp.send('Browser.getBrowserCommandLine');
    const environment = { headless: launch.some(arg => arg.startsWith('--headless')), muted: launch.includes('--mute-audio'),
      gpu: gpu.devices.map(({ vendorId, deviceId, deviceString, driverVendor, driverVersion }) =>
        ({ vendorId, deviceId, deviceString, driverVendor, driverVersion })) };
    await cdp.detach();
    return { browser, environment };
  } catch (error) { await browser.close(); throw error; }
}
