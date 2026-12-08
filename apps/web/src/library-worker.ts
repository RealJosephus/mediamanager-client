import { version } from '../package.json';
import { discoverSourcePlugins } from './plugin-loader';
import { createLibraryHub } from './library-hub';
import type { LibraryRequest } from './library-source';

const initialLocale = typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language
  ? navigator.language : 'en-US';
const hub = createLibraryHub(discoverSourcePlugins(), version, { locale: initialLocale });

async function execute(command: LibraryRequest) {
  switch (command.method) {
    case 'setLocale': return hub.setLocale(...command.args);
    case 'resolveDeliveryRoute': return hub.resolveDeliveryRoute(...command.args);
    case 'listPlugins': return hub.listPlugins();
    case 'setPluginEnabled': return hub.setPluginEnabled(...command.args);
    case 'connectSlot': return hub.connectSlot(...command.args);
    case 'listSlots': return hub.listSlots();
    case 'selectSlot': return hub.selectSlot(...command.args);
    case 'moveSlot': return hub.moveSlot(...command.args);
    case 'removeSlot': return hub.removeSlot(...command.args);
    case 'signOut': return hub.signOut();
    case 'browse': return hub.browse(...command.args);
    case 'browseSeries': return hub.browseSeries(...command.args);
    case 'seriesSeasons': return hub.seriesSeasons(...command.args);
    case 'seasonEpisodes': return hub.seasonEpisodes(...command.args);
    case 'nextUp': return hub.nextUp(...command.args);
    case 'details': return hub.details(...command.args);
    case 'prepare': return hub.prepare(...command.args);
    case 'update': return hub.update(...command.args);
    case 'browseMerged': return hub.browseMerged(...command.args);
    case 'resolvePlayableSources': return hub.resolvePlayableSources(...command.args);
  }
}

// H-40: Separate slot-lifecycle & playback control lanes from slow browse/search queries so a
// stalled catalog query never blocks playback stop reports or sign-out cleanup.
let authLifecycle = Promise.resolve();
let playbackLane = Promise.resolve();

function respond(data: LibraryRequest, run: () => Promise<unknown>) {
  void run().then(
    value => self.postMessage({ id: data.id, value }),
    reason => self.postMessage({ id: data.id, error: reason instanceof Error ? reason.message : 'request' }),
  );
}

self.onmessage = ({ data }: MessageEvent<LibraryRequest>) => {
  if (data.method === 'connectSlot' || data.method === 'removeSlot' || data.method === 'signOut' || data.method === 'setPluginEnabled') {
    // Finish an in-flight sign-in before a closing view relinquishes its session.
    const next = authLifecycle.then(() => execute(data));
    authLifecycle = next.then(() => undefined, () => undefined);
    respond(data, () => next);
    return;
  }
  if (data.method === 'prepare' || data.method === 'update') {
    // Playback negotiation and stop/progress updates serialize on their own priority lane.
    const next = playbackLane.then(() => execute(data));
    playbackLane = next.then(() => undefined, () => undefined);
    respond(data, () => next);
    return;
  }
  // Browse/detail/metadata queries wait only for any in-flight sign-in, without blocking each other or stop().
  respond(data, () => authLifecycle.then(() => execute(data)));
};
