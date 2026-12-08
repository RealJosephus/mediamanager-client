import { connectCatalog } from '../../../packages/plugins/source-mediamanager/catalog.mjs';
import { version } from '../package.json';
import type { LibraryRequest } from './library-source';

let catalog: Awaited<ReturnType<typeof connectCatalog>> | undefined;
async function execute(command: LibraryRequest) {
  if (command.method === 'connect') {
    catalog = await connectCatalog({ ...command.args[0], version });
    return catalog.name;
  }
  if (command.method === 'signOut') {
    await catalog?.signOut();
    catalog = undefined;
    return;
  }
  if (!catalog) throw new Error('unauthorized');
  switch (command.method) {
    case 'browse': return catalog.browse(...command.args);
    case 'browseSeries': return catalog.browseSeries(...command.args);
    case 'seriesSeasons': return catalog.seriesSeasons(...command.args);
    case 'seasonEpisodes': return catalog.seasonEpisodes(...command.args);
    case 'nextUp': return catalog.nextUp(...command.args);
    case 'details': return catalog.details(...command.args);
    case 'prepare': return catalog.prepare(...command.args);
    case 'update': return catalog.update(...command.args);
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
