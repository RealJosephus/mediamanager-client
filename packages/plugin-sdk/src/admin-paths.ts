import type { SourceAdminPathEntry, UiSchemaField } from './index.ts';

type PathKind = NonNullable<SourceAdminPathEntry['kind']>;
type Field = Pick<UiSchemaField, 'kind' | 'id'>;

export function adminPathKind(field: Field): PathKind | undefined {
  return field.kind === 'directory-picker' ? 'directory' : field.kind === 'file-picker' ? 'file' : undefined;
}

type Grant = { kind: PathKind; parent?: string };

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
    for (const entry of entries) {
      if (!entry || typeof entry.value !== 'string' || !entry.value || typeof entry.label !== 'string' || !entry.label ||
          entry.kind !== undefined && entry.kind !== 'directory' && !(entry.kind === 'file' && kind === 'file') ||
          entry.disabled !== undefined && typeof entry.disabled !== 'boolean' || next.has(entry.value) ||
          tree.has(entry.value) && tree.get(entry.value)?.parent !== parent) throw Error('response');
      next.set(entry.value, { kind: entry.kind ?? 'directory', parent });
    }
    for (const entry of entries) if (entry.disabled) next.delete(entry.value);
    // Re-listing a directory withdraws the entire subtree of a missing or retyped entry.
    // Parents are always granted before their children in the insertion order.
    for (const [path, grant] of tree) {
      if (grant.parent === parent ? next.get(path)?.kind !== grant.kind
        : grant.parent !== undefined && tree.get(grant.parent)?.kind !== 'directory') tree.delete(path);
    }
    for (const [path, grant] of next) tree.set(path, grant);
    this.#grants.set(field.id, tree);
    return entries;
  }
}
