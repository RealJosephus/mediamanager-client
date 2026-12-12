import { drain, receive, storage, takeOriginalBody } from './platform.mjs';
import { toBase64 } from '@exodus/bytes/base64.js';
import { sourceEndpoint } from '@mediamanager/host-core/source-endpoint';
import * as provider from 'tv:provider';

const execute = sourceEndpoint(provider, storage, takeOriginalBody, toBase64);
globalThis.tvReceive = json => receive(JSON.parse(json), execute);
globalThis.tvDrain = drain;
