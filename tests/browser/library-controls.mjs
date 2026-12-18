// Wait for the connected library, even if the start page is still restoring accounts.
export function librarySettings(page, sources) {
  const description = sources === undefined ? '[aria-description^="Sources ("]' : `[aria-description="Sources (${sources})"]`;
  return page.getByRole('button', { name: 'Settings', exact: true }).and(page.locator(description));
}

// Select the actual title link, independently of year, runtime and the adjacent actions menu.
export function libraryCard(page, title) {
  return page.locator('.catalog-grid:visible .card-link').filter({ has: page.getByText(title, { exact: true }) });
}

export async function signOut(page) {
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  const review = page.getByRole('alertdialog', { name: 'Sign out of all sources?' });
  await review.getByRole('button', { name: 'Sign out', exact: true }).click();
}
