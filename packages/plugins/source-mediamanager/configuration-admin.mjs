// @ts-check

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @returns {import('../media-browser-admin.mjs').ReviewConfiguration} */
export function configurationEditor(request) {
  return async path => {
    const snapshot = await (await request(path + '?includeRevision=true')).json();
    const revision = snapshot?.Revision;
    if (typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision)
      || !snapshot.Configuration || typeof snapshot.Configuration !== 'object') throw new Error('response');
    return {
      document: snapshot.Configuration,
      async commit(value) {
        try {
          await request(path + '?configurationRevision=' + revision, { method: 'POST', body: JSON.stringify(value) });
        } catch (error) {
          if (/** @type {{status?: number}} */ (error)?.status === 409) throw new Error('configuration-changed');
          throw error;
        }
      },
    };
  };
}
