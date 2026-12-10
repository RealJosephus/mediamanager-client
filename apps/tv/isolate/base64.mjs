import { fromBase64, toBase64 } from '@exodus/bytes/base64.js';

// URL's compact tables use atob during module initialization.
globalThis.atob = value => Array.from(fromBase64(value, { padding: 'both' }), b => String.fromCharCode(b)).join('');
globalThis.btoa = value => toBase64(Uint8Array.from(value, char => char.charCodeAt(0)));
