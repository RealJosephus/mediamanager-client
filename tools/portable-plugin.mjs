import { createHash } from 'node:crypto';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { build } from 'vite';
import { validatePluginManifest } from '../packages/plugin-sdk/src/index.ts';
import { recordWebProgram, releaseInputs } from './release/vite-inputs.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const packages = resolve(root, 'packages/plugins');
const sdk = resolve(root, 'packages/plugin-sdk/src');
const exportsBySlot = {
  source: ['connectSource', 'restoreSource', 'beginDeviceSignIn', 'beginConnectionFlow'],
  danmaku: ['fetchDanmakuComments', 'findDanmakuMatches', 'filterDanmakuComments'],
  'video-mask': ['describeVideoMask'],
  'spatial-depth': ['describeSpatialDepth'],
  'video-shader': ['listVideoShaderPasses'],
  'playback-filter': ['listPlaybackFilters', 'detectPlaybackCrop'],
  workspace: ['openWorkspace'],
};

function inside(base, path) {
  const part = relative(base, path);
  return !!part && !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
}

// Close the import graph before evaluating anything. No app, decoder, sibling provider,
// npm or platform dependency may be pulled into a portable entry through a helper.
async function dependencies(directory, entry) {
  const inputs = new Set();
  const standard = dirname(directory) === packages;
  async function visit(path) {
    if (inputs.has(path)) return;
    if (await realpath(path) !== path) throw Error('Plugin dependency cannot be a symbolic link: ' + path);
    const local = inside(directory, path) && /\.(?:m?js|json)$/i.test(path);
    const shared = standard && dirname(path) === packages && path.endsWith('.mjs');
    if (!local && !shared && !(inside(sdk, path) && path.endsWith('.ts'))) {
      throw Error('Plugin dependency outside its package: ' + path);
    }
    inputs.add(path);
    if (path.endsWith('.json')) return;
    const source = ts.createSourceFile(path, await readFile(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const imports = [];
    function check(node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const name = node.moduleSpecifier;
        if (name && !node.isTypeOnly) {
          if (!ts.isStringLiteral(name) || !/^\.{1,2}\//.test(name.text) || /[\\?#]/.test(name.text)) {
            throw Error('Plugin imports must reference local files: ' + path);
          }
          imports.push(resolve(dirname(path), name.text));
        }
      } else if (node.kind === ts.SyntaxKind.ImportKeyword || ts.isImportEqualsDeclaration(node) || ts.isMetaProperty(node)
        || ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression)
          && ['require', 'importScripts', 'eval', 'Function'].includes(node.expression.text))) {
        throw Error('Plugin entry cannot load code at runtime: ' + path);
      }
      ts.forEachChild(node, check);
    }
    check(source);
    for (const dependency of imports) await visit(dependency);
  }
  await visit(entry);
  return inputs;
}

// Bundle imports *only* for the isolated page world. Neither the worker
// entry, host SDK, network modules nor cross-provider assets can be included.
async function pageProgram(manifest, directory, entry, worker) {
  const inputs = await dependencies(directory, entry);
  for (const id of inputs) {
    if (worker.has(id) || !/\.m?js$/.test(id) || inside(sdk, id)) throw Error('Invalid page dependency ' + id);
  }
  const [bundle] = await build({
    root, configFile: false, publicDir: false, logLevel: 'error', envFile: false,
    plugins: releaseInputs(manifest.id),
    // Strip bundler path comments so packaging and verification agree from
    // both the application directory and the repository root.
    build: { write: false, target: 'es2020', minify: true, rolldownOptions: { platform: 'neutral' },
      lib: { entry, name: 'page', formats: ['iife'], fileName: () => 'page.js' } },
  });
  const result = bundle.output[0];
  if (bundle.output.length !== 1 || result.type !== 'chunk' || result.imports.length || result.dynamicImports.length ||
      result.exports.length || Object.keys(result.modules).some(id => id !== 'rolldown:runtime' && !inputs.has(resolve(id)))) {
    throw Error('Expected a standalone page asset for ' + manifest.id);
  }
  return result.code;
}

// Spatial descriptors are also packaged byte-for-byte in the Android asset inventory.
export async function standaloneDescriptor(manifestPath, entry) {
  const inputs = await dependencies(dirname(manifestPath), entry);
  if (inputs.size !== 1) throw Error('A spatial descriptor must be a standalone module');
  return readFile(entry, 'utf8');
}

async function readManifest(manifestPath) {
  // OS temp directories may be reached through aliases (Windows short names, /var on macOS).
  // Canonicalize the parent only. The package and all of its inputs must remain real files.
  const manifestFile = resolve(manifestPath);
  const parent = dirname(dirname(manifestFile));
  const canonical = resolve(await realpath(parent), relative(parent, manifestFile));
  if (await realpath(canonical) !== canonical) throw Error('Plugin manifest cannot be a symbolic link');
  const checked = validatePluginManifest(JSON.parse(await readFile(canonical, 'utf8')));
  if (!checked.valid) throw Error('Invalid portable plugin: ' + checked.errors.join(', '));
  return { manifestPath: canonical, manifest: checked.manifest };
}

/** Compile the same freestanding ES module for the browser worker and the Hermes compiler. */
export async function portablePlugin(manifestPath) {
  return compilePlugin(await readManifest(manifestPath));
}

async function compilePlugin({ manifestPath, manifest }) {
  const directory = dirname(manifestPath);
  const entry = resolve(directory, manifest.entry);
  if (!inside(directory, entry)) throw Error('Invalid plugin entry');
  const inputs = await dependencies(directory, entry);
  const contract = exportsBySlot[manifest.slot];
  const source = ts.createSourceFile(entry, await readFile(entry, 'utf8'), ts.ScriptTarget.Latest);
  const names = new Set();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const specifier of statement.exportClause.elements) names.add(specifier.name.text);
    } else if (statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      if (statement.name) names.add(statement.name.text);
      if (ts.isVariableStatement(statement)) for (const decl of statement.declarationList.declarations) names.add(decl.name.text);
    }
  }
  const exposed = contract.filter(name => names.has(name));
  if (exposed[0] !== contract[0]) throw Error('Missing plugin entry point: ' + contract[0]);
  const facade = resolve(directory, '__portable_entry__.mjs');
  const virtual = '\0portable-plugin-entry';
  const [bundle] = await build({
    root, configFile: false, publicDir: false, logLevel: 'error', envFile: false,
    plugins: [...releaseInputs(manifest.id), {
      name: 'portable-entry',
      enforce: 'pre',
      resolveId(id) { if (isAbsolute(id) && resolve(id) === facade) return virtual; },
      load(id) {
        if (id === virtual) return 'export { ' + exposed.join(', ') + ' } from ' + JSON.stringify(entry.replaceAll('\\', '/')) + ';';
      },
    }],
    build: { write: false, target: 'es2020', minify: false, rolldownOptions: { platform: 'neutral' },
      lib: { entry: facade, formats: ['es'], fileName: () => 'provider.js' } },
  });
  const output = bundle.output[0];
  if (bundle.output.length !== 1 || output.type !== 'chunk' || output.imports.length || output.dynamicImports.length ||
      output.exports.length !== exposed.length || exposed.some(name => !output.exports.includes(name))) {
    throw Error('Expected a standalone plugin module: ' + manifest.id);
  }
  for (const id of Object.keys(output.modules)) {
    if (!id.startsWith('\0') && id !== 'rolldown:runtime' && !inputs.has(resolve(id))) throw Error('Undeclared plugin build input: ' + id);
  }
  const hash = createHash('sha256').update(output.code).digest('hex');
  // Page assets travel as data. They are never dependencies of a worker or
  // the player UI, even if they happen to have a JavaScript extension.
  const pageAssets = new Map();
  for (const rule of manifest.webMatches ?? []) {
    for (const name of [...(rule.cssAssets ?? []), ...(rule.jsAssets ?? [])]) {
      if (pageAssets.has(name)) continue;
      const path = resolve(directory, name);
      if (!inside(directory, path) || await realpath(path) !== path || inputs.has(path)) throw Error('Invalid page asset ' + name);
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path));
      const source = /\.m?js$/.test(name) && ts.isExternalModule(ts.createSourceFile(path, raw, ts.ScriptTarget.Latest))
        ? await pageProgram(manifest, directory, path, inputs) : raw;
      if (!source.trim() || source.includes('\0') || Buffer.byteLength(source) > 1024 * 1024) throw Error('Invalid page text');
      const digest = createHash('sha256').update(source).digest('hex');
      pageAssets.set(name, { file: 'assets/page-' + digest + '.txt', source,
        input: source === raw ? undefined : createHash('sha256').update(raw).digest('hex') });
    }
  }
  return { manifest, code: output.code, file: 'assets/provider-' + hash + '.js', exports: exposed, pageAssets };
}

/** One package identity across every slot, before applying any platform selection.
 * A directory name is also the Metro image key. A mismatched ID would bind someone
 * else's permission and storage to that image. Never infer packages from old output. */
export async function* packagedPrograms(root = packages, include = () => true) {
  const entries = await readdir(root, { withFileTypes: true });
  if (entries.some(item => item.isSymbolicLink())) throw Error('Plugin packages cannot be symbolic links');
  const inventory = [];
  for (const dir of entries.filter(item => item.isDirectory()).map(item => item.name).sort()) {
    const record = await readManifest(join(root, dir, 'manifest.json'));
    if (record.manifest.id !== dir) throw Error('Invalid plugin directory: ' + dir);
    if (include(record.manifest.slot)) inventory.push(record);
  }
  for (const record of inventory) {
    yield { manifestPath: record.manifestPath, program: await compilePlugin(record) };
  }
}

export async function webPrograms(root = packages) {
  const programs = new Map();
  // Spatial depth entries and shader sources travel together in the Quest asset inventory.
  for await (const { program } of packagedPrograms(root, slot => slot !== 'spatial-depth')) {
    recordWebProgram(program);
    programs.set(program.manifest.id, program);
  }
  return programs;
}
