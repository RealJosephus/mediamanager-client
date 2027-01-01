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

/** @param {string} target @returns {Block} */
export function connectionIdentity(target) {
  const [name, address, extra] = target.split('\n');
  if (!name?.trim() || !address?.trim() || extra !== undefined) return { kind: 'identity', text: target };
  return { kind: 'identity', label: name, text: address };
}
