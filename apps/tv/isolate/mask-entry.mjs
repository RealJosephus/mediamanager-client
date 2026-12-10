import { receive, drain, storage } from './platform.mjs';
import { describeVideoMask } from 'tv:danmaku-provider';

let context;
async function execute(method, args) {
  if (method === 'initialize') {
    context = { ...args[0], storage };
    return;
  }
  if (method === 'describe' && context) return describeVideoMask(args[0], context);
  throw new Error('Unsupported mask operation');
}
globalThis.tvReceive = json => receive(JSON.parse(json), execute);
globalThis.tvDrain = drain;
