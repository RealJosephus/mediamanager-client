let calls = 0;
export async function listVideoShaderPasses(_values, { storage }) {
  const saved = Number(await storage.get('calls')) + 1;
  await storage.set('calls', String(saved));
  return [{ id: 'identity', name: `Heap ${++calls}, storage ${saved}`, tier: 'fast', glslAsset: 'identity.glsl' }];
}
