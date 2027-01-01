// @ts-check
/** @typedef {import('../plugin-sdk/src/index.ts').ConnectionBlock} Block */

/** Supply identical text to hosts that display the plain description.
 * @param {(Block|string|false|undefined|null)[]} entries */
export function connectionCopy(...entries) {
  /** @type {Block[]} */
  const blocks = [];
  for (const entry of entries) {
    if (!entry) continue;
    const block = typeof entry === 'string' ? { kind: /** @type {const} */ ('text'), text: entry } : entry;
    if (block.text.trim()) blocks.push(block.label?.trim() ? block : { kind: block.kind, text: block.text });
  }
  const description = blocks.map(block => (block.label ? block.label + '\n' : '') + block.text).join('\n\n');
  if (!description || blocks.length > 128 || blocks.some(block => block.label && block.label.length > 256)) return { description };
  return { description, blocks };
}

/** Keep the connection endpoint independent of the editable server name.
 * @param {import('../plugin-sdk/src/index.ts').SourceConnectionPage} page
 * @param {string} address @param {string} [name]
 * @returns {import('../plugin-sdk/src/index.ts').SourceConnectionPage} */
export function serverPage(page, address, name) {
  const label = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim() : '';
  const { blocks, ...base } = page;
  // The host can still display its own endpoint alongside a full review.
  if (blocks && blocks.length >= 128) return page;
  const identity = { kind: /** @type {const} */ ('identity'), text: address };
  const content = blocks ?? [page.description];
  const copy = connectionCopy({ ...identity, ...label && label.length <= 256 && { label } }, ...content);
  if (copy.description.length <= 8192) return { ...base, ...copy };
  // Keep the entire warning or review if a long name would push the page
  // past the connection contract. The endpoint takes priority over its alias.
  const compact = connectionCopy(identity, ...content);
  return compact.description.length <= 8192 ? { ...base, ...compact } : page;
}
