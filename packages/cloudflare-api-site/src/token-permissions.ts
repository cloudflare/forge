export const TOKEN_PERMISSIONS_EXTENSION = 'x-api-token-group';

export const TOKEN_PERMISSIONS_LEAD = 'Accepted token permissions (at least one required):';

/** `descriptionHtml` without the token permissions sentence that ends it, for a page that lists them instead. */
export function withoutTokenPermissions(descriptionHtml: string | undefined): string | undefined {
  if (descriptionHtml === undefined) return undefined;
  const at = descriptionHtml.lastIndexOf(`<p>${TOKEN_PERMISSIONS_LEAD}`);
  return at === -1 ? descriptionHtml : descriptionHtml.slice(0, at).trimEnd() || undefined;
}
