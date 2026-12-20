// @ts-check
export const adminGuid = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

/** @param {string} id @param {string} label @param {string} confirmMessage @returns {import('../plugin-sdk/src/index.ts').UiSchemaField} */
export function action(id, label, confirmMessage) {
  return { id, kind: 'danger-action', label, confirmMessage };
}

// Named configuration caches on older servers are case sensitive even where
// the backing XML filename and the HTTP route are not. Match the writers.
/** @param {string} page */
export function configurationPath(page) {
  return 'System/Configuration' + (page === 'server' ? '' : '/' + page.toLowerCase());
}
