import { drain, receive, storage } from './platform.mjs';
import { listVideoShaderPasses } from 'tv:provider';

async function execute(method, [values, context]) {
  if (method !== 'passes') throw new Error('unsupported');
  return listVideoShaderPasses(values, { ...context, storage, fetch: globalThis.fetch });
}
globalThis.tvReceive = json => receive(JSON.parse(json), execute);
globalThis.tvDrain = drain;
