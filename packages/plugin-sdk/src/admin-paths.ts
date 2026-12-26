import type { SourceAdminPathEntry, UiSchemaField } from './index.ts';

type PathKind = NonNullable<SourceAdminPathEntry['kind']>;
type Field = Pick<UiSchemaField, 'kind' | 'id'>;

export function adminPathKind(field: Field): PathKind | undefined {
  return field.kind === 'directory-picker' ? 'directory' : field.kind === 'file-picker' ? 'file' : undefined;
}

type Grant = { kind: PathKind; root: boolean; parent?: string };

/** Instantiate once per authorized form revision. Paths are provider-owned opaque identifiers. */
export class AdminPathGrants {
  readonly #grants = new Map<string, Map<string, Grant>>();
  readonly #pending = new Map<string, object>();

  allows(field: Field, value: unknown): boolean {
    const kind = adminPathKind(field);
    return !!kind && typeof value === 'string' && this.#grants.get(field.id)?.get(value)?.kind === kind;
  }

  parent(field: Field, value: string) {
    if (!this.allows(field, value)) throw Error('forbidden');
    return this.#grants.get(field.id)!.get(value)!.parent;
  }

  async list(field: Field, parent: string | undefined, read: () => Promise<readonly SourceAdminPathEntry[]>) {
    const kind = adminPathKind(field);
    const tree = this.#grants.get(field.id) ?? new Map<string, Grant>();
    if (!kind || parent !== undefined && tree.get(parent)?.kind !== 'directory') throw Error('forbidden');
    const request = {};
    this.#pending.set(field.id, request);
    const entries = await read();
    if (this.#pending.get(field.id) !== request) throw Error('configuration-changed');
    this.#pending.delete(field.id);
    const next = new Map<string, Grant>();
    if (!Array.isArray(entries)) throw Error('response');
    // A mounted directory can occur both in the root list and under one other
    // directory. Keep that edge for cycle checks, even when both are roots.
    const ancestors = new Set<string>();
    for (let path = parent; path !== undefined; path = tree.get(path)?.parent) ancestors.add(path);
    for (const entry of entries) {
      if (!entry || typeof entry.value !== 'string' || !entry.value || typeof entry.label !== 'string' || !entry.label ||
          entry.kind !== undefined && entry.kind !== 'directory' && !(entry.kind === 'file' && kind === 'file') ||
          entry.disabled !== undefined && typeof entry.disabled !== 'boolean' || next.has(entry.value) ||
          ancestors.has(entry.value)) throw Error('response');
      const previous = tree.get(entry.value);
      const type = entry.kind ?? 'directory';
      if (previous?.parent !== undefined && parent !== undefined && previous.parent !== parent) throw Error('response');
      const overlap = parent === undefined ? previous?.parent !== undefined : previous?.root;
      if (overlap && (type !== 'directory' || previous?.kind !== 'directory')) throw Error('response');
      next.set(entry.value, { kind: type, root: parent === undefined || previous?.root === true, parent: parent ?? previous?.parent });
    }
    for (const entry of entries) if (entry.disabled) next.delete(entry.value);
    // Only the root listing can revoke an independent mount. Losing its
    // secondary entry must not reassign the grant to the enclosing directory.
    for (const [path, grant] of tree) {
      if (parent === undefined ? grant.root : grant.parent === parent) {
        if (next.get(path)?.kind === grant.kind) continue;
        if (parent !== undefined && grant.root) delete grant.parent;
        else tree.delete(path);
      }
    }
    // Non-root parents always precede their children. Roots may have been
    // discovered before their enclosing directory, so unlink them last.
    for (const [path, grant] of tree) {
      if (!grant.root && tree.get(grant.parent!)?.kind !== 'directory') tree.delete(path);
    }
    for (const [path, grant] of next) tree.set(path, grant);
    for (const grant of tree.values()) {
      if (grant.root && grant.parent !== undefined && tree.get(grant.parent)?.kind !== 'directory') delete grant.parent;
    }
    this.#grants.set(field.id, tree);
    return entries;
  }
}
