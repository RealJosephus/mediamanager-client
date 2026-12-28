import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validatePluginManifest } from '../../packages/plugin-sdk/src/index.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

async function collectFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['.expo', 'node_modules', 'dist', 'target'].includes(entry.name)) continue;
      // Expo generates projects at the app root. The platform directories
      // inside each native module contain the actual shipped host code.
      if (dir === join(repoRoot, 'apps', 'tv') && ['android', 'ios'].includes(entry.name)) continue;
      if (dir.startsWith(join(repoRoot, 'apps')) && ['.gradle', '.build', 'build', 'Pods', 'gen'].includes(entry.name)) continue;
      files.push(...await collectFiles(full));
    } else {
      files.push(full);
    }
  }
  return files;
}

test('host packages and apps remain strictly protocol-neutral with zero hardcoded plugin names or imports', async () => {
  const hostRoots = [
    join(repoRoot, 'packages', 'design-tokens', 'src'),
    join(repoRoot, 'packages', 'host-core', 'src'),
    join(repoRoot, 'packages', 'host-core', 'osd'),
    join(repoRoot, 'packages', 'plugin-sdk', 'src'),
    join(repoRoot, 'packages', 'sqlite-engine', 'src'),
    join(repoRoot, 'packages', 'sqlite-engine', 'schema'),
    join(repoRoot, 'packages', 'app-state', 'src'),
    join(repoRoot, 'packages', 'i18n', 'src'),
    join(repoRoot, 'packages', 'libmedia-custom', 'src'),
    join(repoRoot, 'packages', 'broadcast-subtitles'),
    join(repoRoot, 'packages', 'subtitle-layout'),
    join(repoRoot, 'apps', 'web', 'src'),
    join(repoRoot, 'apps', 'tv'),
    join(repoRoot, 'apps', 'tauri'),
  ];

  const plugins = await readdir(join(repoRoot, 'packages', 'plugins'), { withFileTypes: true });
  const ids = plugins.filter(entry => entry.isDirectory()).map(entry => entry.name.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'));
  const forbiddenIds = new RegExp('\\b(?:' + ids.join('|') + ')\\b', 'i');
  const forbiddenTokens = /\b(jellyfin|emby|bilibili|youtube|dandanplay|alist|x-stream-[\w-]+|x-connect-usertoken|misaka_danmu|serverKind|server_kind|sourceMediaManager|sourceJellyfin|sourceEmby|sourceTmdb|sourceBilibili|sourceYoutube|BlockedChannels|BlockedMediaFolders|EnableLyricManagement)\b/i;
  const sourceFields = /\b(?:PlaybackPositionTicks|RunTimeTicks|StartPositionTicks|PositionTicks|MediaSourceId|UserViews|PlaySessionId|AudioStreamIndex|SubtitleStreamIndex|MediaStreams|DateLastMediaAdded)\b/;
  const forbiddenPluginImport = /packages\/plugins\/[a-z0-9-]+/i;
  const forbiddenNativeControls = /<select\b|type=['"]checkbox['"]/i;
  const forbiddenPreReleaseMigration = /user_version|001-vertical|002-multi|ALTER\s+TABLE/i;

  for (const root of hostRoots) {
    for (const file of await collectFiles(root)) {
      const rel = relative(repoRoot, file).replaceAll('\\', '/');
      if (rel.includes('/tests/') || !/\.(?:ts|tsx|js|mjs|json|sql|rs|kt|java|swift|m|mm|h|hpp|inc|c|cpp|frag|vert)$/.test(file)) continue;
      const content = await readFile(file, 'utf8');
      assert.equal(forbiddenIds.test(content), false, 'Plugin identity in host file: ' + rel);

      assert.equal(forbiddenTokens.test(content), false, `Protocol/plugin name leak in host file: ${rel}`);
      assert.equal(sourceFields.test(content), false, `Source response field in host file: ${rel}`);
      assert.equal(forbiddenPluginImport.test(content), false, `Hardcoded plugin directory import in host file: ${rel}`);
      assert.equal(forbiddenPreReleaseMigration.test(content), false, `Pre-release schema migration artifact in: ${rel}`);
      if (rel.startsWith('apps/web/src/')) {
        assert.equal(forbiddenNativeControls.test(content), false, `Forbidden native <select>/checkbox in: ${rel}`);
      }
    }
  }
});

const FORBIDDEN_PLUGIN_HOST_IMPORT = /(?:^|['"`(])(?:\.\.\/)+(?:apps\/|(?:packages\/)?(?:host-core|sqlite-engine|app-state|design-tokens|i18n|libmedia-custom)\b)|['"`]@mediamanager\/(?:host-core|sqlite-engine|app-state|design-tokens|i18n|libmedia-custom)\b|(?:^|['"`(])packages\/(?:host-core|sqlite-engine|app-state|design-tokens|i18n|libmedia-custom)\b/i;

function checkPluginCodeIsolation(code: string): boolean {
  return !FORBIDDEN_PLUGIN_HOST_IMPORT.test(code) && !/(?:^|['"`(/])apps\//.test(code)
    && !/['"`](?:\.\.\/)+package\.json['"`]/.test(code);
}

test('all plugins under packages/plugins respect strict portability, isolation, and default-OFF safety boundaries', async () => {
  const pluginsRoot = join(repoRoot, 'packages', 'plugins');
  const dirs = await readdir(pluginsRoot, { withFileTypes: true });
  for (const dir of dirs) {
    if (dir.isFile() && /\.m?js$/.test(dir.name)) {
      assert.ok(checkPluginCodeIsolation(await readFile(join(pluginsRoot, dir.name), 'utf8')), 'Shared plugin dependency: ' + dir.name);
    }
    if (!dir.isDirectory()) continue;
    const pluginDir = join(pluginsRoot, dir.name);
    const files = await collectFiles(pluginDir);

    // Plugins must NEVER import host app or core runtime internals.
    for (const file of files) {
      if (!/\.(js|mjs|ts)$/.test(file)) continue;
      const code = await readFile(file, 'utf8');
      assert.equal(checkPluginCodeIsolation(code), true, `Plugin ${dir.name} must not depend on host internals (${file})`);
    }

    // Every plugin package directory MUST carry a readable, valid manifest.json (no silent catch/skip).
    const manifestPath = join(pluginDir, 'manifest.json');
    const rawText = await readFile(manifestPath, 'utf8');
    const raw = JSON.parse(rawText) as Record<string, unknown>;

    const checked = validatePluginManifest(raw);
    assert.equal(checked.valid, true, `Plugin ${dir.name} manifest invalid: ${checked.valid ? '' : checked.errors.join('; ')}`);
    const manifest = checked.manifest;
    assert.doesNotMatch(manifest.id, /-official$/i);
    assert.equal(manifest.id, dir.name, `Plugin directory ${dir.name} must match manifest id ${manifest.id}`);

    if (manifest.slot === 'source') {
      const playable = manifest.sourceCapabilities?.includes('playback') ?? false;
      // Non-playable pure metadata discovery plugins must default strictly to OFF.
      if (!playable) {
        assert.equal(manifest.defaultEnabled, false, `Metadata-only plugin ${manifest.id} must have defaultEnabled: false`);
      }
      // Risky opt-in switches (externalProxy, danmuProbe) must default strictly to false.
      for (const section of manifest.uiSchema?.sections ?? []) {
        for (const field of section.fields) {
          if (field.id === 'externalProxy' || field.id === 'danmuProbe') {
            assert.equal(field.defaultValue, false, `Plugin ${manifest.id} field ${field.id} must default to false`);
          }
        }
      }
    } else if (manifest.slot === 'spatial-depth' || manifest.slot === 'video-shader' || manifest.slot === 'video-mask') {
      assert.equal(manifest.defaultEnabled, false, `GPU/post-process plugin ${manifest.id} must default to OFF`);
    }
  }
});

test('architecture guard rejects malformed manifests, unsafe schemes, CSS without webEngine, and host-internal imports in synthetic plugins', () => {
  assert.equal(checkPluginCodeIsolation("import { x } from '../../host-core/src/index.ts';"), false);
  assert.equal(checkPluginCodeIsolation("import { x } from '../../app-state/src/index.ts';"), false);
  assert.equal(checkPluginCodeIsolation("import { x } from '@mediamanager/host-core';"), false);
  assert.equal(checkPluginCodeIsolation("import { x } from '../../apps/web/src/library-hub.ts';"), false);
  assert.equal(checkPluginCodeIsolation("import client from '../../package.json' with { type: 'json' };"), false);
  assert.equal(checkPluginCodeIsolation("import { x } from 'packages/sqlite-engine/src/index.ts';"), false);
  assert.equal(checkPluginCodeIsolation("export async function connectSource(values, ctx) { return { playable: true }; }"), true);

  const badScheme = validatePluginManifest({
    id: 'bad-scheme', name: 'Bad', version: '1.0.0', slot: 'source', entry: 'https://evil.example/a.mjs',
  });
  assert.equal(badScheme.valid, false);
  const badDefault = validatePluginManifest({
    id: 'bad-flag', name: 'Bad', version: '1.0.0', slot: 'source', entry: 'catalog.mjs', defaultEnabled: 'yes',
  });
  assert.equal(badDefault.valid, false);
  const illegalHostCss = validatePluginManifest({
    id: 'bad-css', name: 'Host CSS Injection', version: '1.0.0', slot: 'source', entry: 'catalog.mjs', assets: ['inject.css'],
  });
  assert.equal(illegalHostCss.valid, false);
  const validSubViewportCss = validatePluginManifest({
    id: 'valid-viewport', name: 'Sub Viewport', version: '1.0.0', slot: 'source', entry: 'catalog.mjs',
    requiredHostCapabilities: ['webEngine'],
    assets: ['clean.css'],
    webMatches: [{ matches: ['https://example.com/*'], cssAssets: ['clean.css'] }],
  });
  assert.equal(validSubViewportCss.valid, true);
});
