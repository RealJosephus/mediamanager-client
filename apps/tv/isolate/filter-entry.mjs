import { drain, receive } from './platform.mjs';
import * as provider from 'tv:provider';

async function execute(method, args) {
  if (method === 'plans') return provider.listPlaybackFilters();
  if (method === 'detect' && provider.detectPlaybackCrop) return provider.detectPlaybackCrop(...args);
  throw new Error('unsupported');
}
globalThis.tvReceive = json => receive(JSON.parse(json), execute);
globalThis.tvDrain = drain;
