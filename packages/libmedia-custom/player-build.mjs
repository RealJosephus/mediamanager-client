import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import engine from './engine.json' with { type: 'json' };

export const currentBuild = fileURLToPath(new URL('../../.test-input/web-engine/current', import.meta.url));

function commit(value) {
  if (!/^[a-f0-9]{40}$/.test(value)) throw new Error('Invalid libmedia commit');
  return value;
}

// Resolve once when preparing a build. Serving a prepared player must work offline.
export function resolvePlayerRevision() {
  if (process.env.MM_LIBMEDIA_REVISION) return commit(process.env.MM_LIBMEDIA_REVISION);
  const ref = 'refs/heads/' + engine.branch;
  const head = execFileSync('git', ['ls-remote', '--exit-code', 'https://github.com/' + engine.repository + '.git', ref], { encoding: 'utf8' });
  return commit(head.split('\t')[0]);
}

export function preparedRevision() {
  if (process.env.MM_LIBMEDIA_REVISION) return commit(process.env.MM_LIBMEDIA_REVISION);
  if (existsSync(currentBuild)) return commit(readFileSync(currentBuild, 'utf8').trim());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(resolvePlayerRevision());
