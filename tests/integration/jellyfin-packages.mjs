import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

const guid = 'ff87ac5e-c02d-46ed-896f-f8bf2e3bf204';
const name = 'PackageFixture';
const identity = id => id.replaceAll('-', '').toLowerCase();

// Use the runtime and plugin contracts from the exact image under test. No NuGet feeds or third-party packages.
async function build(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'jellyfin-package-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const sdk = execFileSync('dotnet', ['--list-sdks'], { encoding: 'utf8' }).trim().split('\n').at(-1);
  const [, version, directory] = sdk.match(/^(\S+) \[(.+)\]$/);
  const compiler = join(directory, version, 'Roslyn/bincore/csc.dll');
  const source = fileURLToPath(new URL('./PackageFixture.cs', import.meta.url));
  const libraries = ['System.Private.CoreLib', 'System.Runtime', 'System.Runtime.InteropServices', 'MediaBrowser.Common', 'MediaBrowser.Model'];
  const list = 'for dir in /jellyfin /usr/lib/jellyfin/bin /usr/share/dotnet/shared/Microsoft.NETCore.App/*; do ' +
    'if [ -d "$dir" ]; then ls -1 "$dir"/*.dll; fi; done';
  const paths = execFileSync('docker', ['exec', 'upstream', 'sh', '-c', list], { encoding: 'utf8' }).split('\n');
  for (const library of libraries) {
    const path = paths.find(item => item.endsWith('/' + library + '.dll'));
    assert.ok(path, 'Missing runtime reference ' + library);
    execFileSync('docker', ['cp', 'upstream:' + path, cwd]);
  }
  const outputs = new Map();
  for (const release of ['2.0.0.0', '1.0.0.0']) {
    const dll = name + '.dll';
    execFileSync('dotnet', [compiler, '-nologo', '-nostdlib', '-target:library', '-out:' + dll,
      ...libraries.map(lib => '-reference:' + lib + '.dll'), ...(release.startsWith('2') ? ['-define:UPDATE'] : []), source],
      { cwd, stdio: 'inherit' });
    execFileSync('python3', ['-m', 'zipfile', '-c', release + '.zip', dll], { cwd });
    outputs.set(release, await readFile(join(cwd, release + '.zip')));
  }
  return outputs;
}

export async function verifyJellyfinPackages(t, { account, admin, root, gateway }) {
  assert.equal(root.origin, 'http://127.0.0.1:18096');
  assert.ok(isIPv4(gateway));
  const archives = await build(t);
  const prefix = '/' + randomUUID() + '/';
  const files = new Map();
  const repository = createServer((request, response) => {
    const file = files.get(request.url);
    if (!file || request.method !== 'GET') return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.data.length }).end(file.data);
  });
  repository.listen(0, gateway);
  await once(repository, 'listening');
  t.after(() => repository.close());
  const origin = 'http://' + gateway + ':' + repository.address().port;
  const versions = Array.from(archives, ([version, data]) => {
    const path = prefix + version + '.zip';
    files.set(path, { type: 'application/zip', data });
    return { version, sourceUrl: origin + path, targetAbi: '10.9.0.0', timestamp: '2025-01-01T00:00:00Z',
      checksum: createHash('md5').update(data).digest('hex') };
  });
  const index = prefix + 'index.json';
  files.set(index, { type: 'application/json', data: Buffer.from(JSON.stringify([{ guid, name, versions,
    category: 'General', owner: 'Integration', overview: 'Package management', description: 'Disposable test plugin' }])) });
  const original = await (await admin('Repositories')).json();
  const installed = async () => (await (await admin('Plugins')).json()).filter(row => identity(row.Id) === identity(guid));
  assert.deepEqual(await installed(), []);
  const view = async page => {
    const state = await account.loadAdminState(page);
    assert.ok(validateUiSchema(state.schema).valid, page);
    return state;
  };
  async function submit(state, sectionTitle, verb) {
    const section = state.schema.sections.find(row => row.title === sectionTitle);
    const action = section?.fields.find(field => field.id.startsWith(verb + ':'));
    assert.ok(action, sectionTitle + ' ' + verb);
    const write = () => account.performAdminAction(action.id, {}, state.baselineSnapshot);
    assert.equal((await write()).outcome, 'completed');
    await assert.rejects(write(), /configuration-changed/);
  }
  try {
    await admin('Repositories', 'POST', [{ Name: 'Integration', Url: origin + index, Enabled: true }]);
    const page = (await view('packages')).pages.find(row => row.label.startsWith(name)).value;
    await submit(await view(page), name + ' 1.0.0.0', 'install');
    const upgrade = await view(page);
    assert.match(upgrade.values.installed, /^PackageFixture · 1\.0\.0\.0 · (?:Restart required|Active|Disabled)$/);
    await submit(upgrade, name + ' 2.0.0.0', 'install');
    assert.deepEqual((await installed()).map(row => row.Version).sort(), ['1.0.0.0', '2.0.0.0']);
    await submit(await view('installed'), name + ' 1.0.0.0', 'plugin:Uninstall');
    assert.deepEqual((await installed()).map(row => row.Version), ['2.0.0.0']);
    await submit(await view('installed'), name + ' 2.0.0.0', 'plugin:Uninstall');
    assert.deepEqual(await installed(), []);
  } finally {
    await admin('Repositories', 'POST', original);
  }
}
