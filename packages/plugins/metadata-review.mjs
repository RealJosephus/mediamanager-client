// @ts-check

/** A conditional read detected a revision change between two metadata requests. */
export class MetadataReadConflict extends Error {
  constructor() { super('configuration-changed'); }
}

/**
 * A background scan can finish while a fresh editor is collecting its fields.
 * Discard the whole read once. Navigation and mutations keep their original revision.
 * @template T
 * @param {object | undefined} cursor
 * @param {() => Promise<T>} read
 * @returns {Promise<T>}
 */
export async function openMetadataSnapshot(cursor, read) {
  try { return await read(); }
  catch (error) {
    if (cursor || !(error instanceof MetadataReadConflict)) throw error;
    return read();
  }
}
