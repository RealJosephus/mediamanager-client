import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pin from './engine.json' with { type: 'json' };

export const playerPatch = fileURLToPath(new URL('./fetch-abort.patch', import.meta.url));
export const playerRevision = pin.revision + '-' + createHash('sha256').update(readFileSync(playerPatch)).digest('hex').slice(0, 12);
