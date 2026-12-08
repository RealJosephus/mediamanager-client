import { version } from '../package.json';
import { discoverSourcePlugins } from './plugin-loader';
import { createLibraryHub } from './library-hub';
import type { LibraryRequest } from './library-source';

const hub = createLibraryHub(discoverSourcePlugins(), version);

async function execute(command: LibraryRequest) {
  switch (command.method) {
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

// Finish an in-flight sign-in before a closing view relinquishes its session.
let previous = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<LibraryRequest>) => {
  previous = previous.then(async () => {
    try { self.postMessage({ id: data.id, value: await execute(data) }); }
    catch (reason) { self.postMessage({ id: data.id, error: reason instanceof Error ? reason.message : 'request' }); }
  });
};
