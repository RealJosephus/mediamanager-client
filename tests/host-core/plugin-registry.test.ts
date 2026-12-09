import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeAdminDiffKeys, createPluginRuntimeRegistry, mergeAdminBaselineSnapshot,
} from '../../packages/host-core/src/index.ts';

test('PluginRuntimeRegistry gates capabilities, enforces default-OFF on GPU/mask slots, and disposes active workspaces on disable', async () => {
  let workspaceDisposed = 0;
  const registry = createPluginRuntimeRegistry([
    {
      manifest: {
        id: 'sample-danmaku',
        name: 'Sample Danmaku',
        version: '1.0.0',
        slot: 'danmaku',
        entry: 'index.mjs',
      },
      async loadModule() {
        return {
          async fetchDanmakuComments(fp) {
            return [
              { timeSeconds: 1.5, text: `Hello ${fp.title}`, mode: 'scroll' },
              { timeSeconds: 2.0, text: 'Spoiler alert!', mode: 'top' },
            ];
          },
        };
      },
    },
    {
      manifest: {
        id: 'sample-shader',
        name: 'Sample Shader Pack',
        version: '1.0.0',
        slot: 'video-shader',
        entry: 'shaders.mjs',
        defaultEnabled: true, // Even if manifest mistakenly requests true, host registry enforces default OFF!
        requiredHostCapabilities: ['webgl2'],
      },
      async loadModule() {
        return {
          listVideoShaderPasses() {
            return [{ id: 'deband', name: 'Deband', category: 'deband', tier: 'fast' }];
          },
        };
      },
    },
    {
      manifest: {
        id: 'sample-workspace',
        name: 'Sample Web Workspace',
        version: '1.0.0',
        slot: 'workspace',
        entry: 'workspace.mjs',
        requiredHostCapabilities: ['webEngine'],
      },
      async loadModule() {
        return {
          async openWorkspace(_values, ctx) {
            assert.ok(ctx.storage);
            return {
              async getSnapshot() {
                return { activeProfileId: 'default', profiles: [], tabs: [], bookmarks: [], history: [], downloads: [] };
              },
              async executeAction() {
                return { activeProfileId: 'default', profiles: [], tabs: [], bookmarks: [], history: [], downloads: [] };
              },
              async dispose() { workspaceDisposed++; },
            };
          },
        };
      },
    },
  ], {
    availableHostCapabilities: new Set(['webgl2']), // Note: 'webEngine' intentionally absent
  });

  const listed = registry.listPlugins();
  const shaderInfo = listed.find(p => p.id === 'sample-shader');
  const workspaceInfo = listed.find(p => p.id === 'sample-workspace');
  assert.equal(shaderInfo?.defaultEnabled, false);
  assert.equal(shaderInfo?.enabled, false);
  assert.equal(workspaceInfo?.eligible, false);
  assert.deepEqual(workspaceInfo?.missingHostCapabilities, ['webEngine']);

  // Ineligible workspace plugin cannot be force-enabled on a platform lacking 'webEngine'.
  await assert.rejects(registry.setPluginEnabled('sample-workspace', true), /unsupported/);

  // Disabled shader plugin refuses execution until explicitly enabled by user.
  await assert.rejects(registry.listVideoShaderPasses('sample-shader'), /forbidden/);
  await registry.setPluginEnabled('sample-shader', true);
  const passes = await registry.listVideoShaderPasses('sample-shader');
  assert.equal(passes.length, 1);

  // Danmaku filtering removes matching keyword/mode rules cleanly.
  const comments = await registry.fetchDanmaku(
    'sample-danmaku',
    { title: 'Episode 1' },
    {},
    [{ id: 'r1', kind: 'keyword', pattern: 'spoiler', enabled: true }],
  );
  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.text, 'Hello Episode 1');

  // Now create a registry WITH 'webEngine' capability and verify workspace disposal when disabled.
  const withWebEngine = createPluginRuntimeRegistry([
    {
      manifest: {
        id: 'sample-workspace',
        name: 'Sample Web Workspace',
        version: '1.0.0',
        slot: 'workspace',
        entry: 'workspace.mjs',
        requiredHostCapabilities: ['webEngine'],
      },
      async loadModule() {
        return {
          async openWorkspace() {
            return {
              async getSnapshot() {
                return { activeProfileId: 'default', profiles: [], tabs: [], bookmarks: [], history: [], downloads: [] };
              },
              async executeAction() {
                return { activeProfileId: 'default', profiles: [], tabs: [], bookmarks: [], history: [], downloads: [] };
              },
              async dispose() { workspaceDisposed++; },
            };
          },
        };
      },
    },
  ], {
    availableHostCapabilities: new Set(['webEngine']),
  });

  await withWebEngine.openWorkspace('sample-workspace');
  await withWebEngine.setPluginEnabled('sample-workspace', false);
  assert.equal(workspaceDisposed, 1);
});

test('mergeAdminBaselineSnapshot preserves untouched baseline fields and guards asymmetric policy fields', () => {
  const baseline = {
    ServerName: 'Cinema Hub',
    EnableMetrics: false,
    BlockedMediaFolders: ['folder-secret-1'],
    BlockedChannels: ['ch-9'],
    EnableLyricManagement: true,
    Nested: { MaxMuxingQueueSize: 2048, KeepOriginal: true },
  };

  const diff = computeAdminDiffKeys(baseline, {
    ServerName: 'Cinema Hub',
    EnableMetrics: true,
  });
  assert.deepEqual(diff, ['EnableMetrics']);

  const merged = mergeAdminBaselineSnapshot(
    baseline,
    {
      EnableMetrics: true,
      BlockedMediaFolders: [], // Untouched asymmetric field in form default must be blocked!
      Nested: { MaxMuxingQueueSize: 4096 },
    },
    { explicitlyTouchedKeys: new Set(['EnableMetrics', 'Nested']) },
  );

  assert.equal(merged.payload.ServerName, 'Cinema Hub');
  assert.equal(merged.payload.EnableMetrics, true);
  assert.deepEqual(merged.payload.BlockedMediaFolders, ['folder-secret-1']);
  assert.deepEqual(merged.protectedSkipped, ['BlockedMediaFolders']);
  assert.deepEqual(merged.payload.Nested, { MaxMuxingQueueSize: 4096, KeepOriginal: true });
});
