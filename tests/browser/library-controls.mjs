// Wait for the connected library, even if the start page is still restoring accounts.
export function librarySettings(page, sources) {
  const description = sources === undefined ? '[aria-description^="Sources ("]' : `[aria-description="Sources (${sources})"]`;
  return page.getByRole('button', { name: 'Settings', exact: true }).and(page.locator(description));
}
