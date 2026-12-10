import { receive, drain, storage } from './platform.mjs';
import { applyStandardDanmakuFilters } from '@mediamanager/host-core';
import { commentWindow, placeComments } from '../danmaku-timeline.ts';
import * as provider from 'tv:danmaku-provider';

let timeline = [], placed = [];
let context;
function filter(raw, rules) {
  const visible = (provider.filterDanmakuComments ?? applyStandardDanmakuFilters)(raw, rules);
  if (!Array.isArray(visible) || visible.length > 200000) throw new Error('size');
  placed = placeComments(visible);
  return visible.length;
}
async function execute(method, args) {
  switch (method) {
    case 'initialize':
      context = { ...args[0], storage, fetch: globalThis.fetch };
      return;
    case 'find':
      if (!provider.findDanmakuMatches) throw new Error('unsupported');
      return provider.findDanmakuMatches(args[0], context, args[1], args[2]);
    case 'load': {
      const raw = await provider.fetchDanmakuComments(args[0], context, args[1], args[2]);
      if (!Array.isArray(raw) || raw.length > 200000) throw new Error('size');
      const count = filter(raw, args[3]);
      timeline = raw;
      return count;
    }
    case 'filter': return filter(timeline, args[0]);
    case 'window': return commentWindow(placed, args[0]);
    default: throw new Error('unsupported');
  }
}
globalThis.tvReceive = json => receive(JSON.parse(json), execute);
globalThis.tvDrain = drain;
