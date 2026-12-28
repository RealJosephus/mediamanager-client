// @ts-check

/** @param {string} direction @param {{source: string, target: string, location: string, storage: string}} route */
export function migrationRoute(direction, { source, target, location, storage }) {
  const product = direction.endsWith('jellyfin') ? 'Jellyfin' : 'Emby';
  const inbound = direction.startsWith('from-');
  const fresh = direction === 'create';
  if (!fresh && !['from-emby', 'to-emby', 'from-jellyfin', 'to-jellyfin'].includes(direction)
    || ![source, target].every(value => ['host', 'docker'].includes(value))
    || !['local', 'ssh', 'transfer', 'account'].includes(location)
    || !['disk', 'mount'].includes(storage)) throw Error('request');
  const sourceName = fresh ? '' : inbound ? product : 'MediaManager';
  const targetName = inbound || fresh ? 'MediaManager' : product;
  const account = location === 'account';
  const remote = ['ssh', 'transfer'].includes(location);
  const container = !fresh && source === 'docker' || target === 'docker';
  const same = location !== 'transfer' && (fresh || target === source);
  return { sourceName, targetName, inbound, fresh, product, account, remote, container,
    readVolume: !fresh && source === 'docker', writeVolume: target === 'docker',
    reviewPaths: !same || storage === 'mount' || container,
    // Mounted media does not imply a mounted database or artwork folder.
    canReuse: !fresh && !account && product === 'Jellyfin' && same && !container,
    canCompact: inbound && product === 'Jellyfin' && !account };
}
