const CF_METADATA_URL = new URL(
  'https://raw.githubusercontent.com/cloudflare/cf/main/packages/cli/src/commands/_generated/_meta/',
);

export function cfMetadataUrl(file: string): URL {
  return new URL(file, CF_METADATA_URL);
}

const requests = new Map<string, Promise<unknown>>();

/**
 * Fetches one of cf's command metadata files from the main branch of
 * cloudflare/cf, such as `commands.json` (every command, with the positionals
 * and options `cf <command> --help` shows) or `hand-written-commands.json`.
 * Each file is fetched once per process.
 */
export function fetchCfMetadata(file: string): Promise<unknown> {
  let request = requests.get(file);
  if (!request) {
    const url = cfMetadataUrl(file);
    request = fetch(url).then(async (response) => {
      if (!response.ok) throw new Error(`cf metadata: ${url.href} answered ${response.status}`);
      return response.json();
    });
    requests.set(file, request);
  }
  return request;
}
