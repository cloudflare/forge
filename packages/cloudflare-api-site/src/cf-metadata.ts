const CF_URL = new URL('https://raw.githubusercontent.com/cloudflare/cf/');
const CF_BRANCH = 'main';
const CF_METADATA = 'packages/cli/src/commands/_generated/_meta/';

export function cfMetadataUrl(file: string, revision = process.env['FORGE_CF_REVISION']): URL {
  const ref = revision?.trim() || CF_BRANCH;
  return new URL(`${encodeURIComponent(ref)}/${CF_METADATA}${file}`, CF_URL);
}

const requests = new Map<string, Promise<unknown>>();

/**
 * Fetches one of cf's command metadata files from cloudflare/cf at
 * `FORGE_CF_REVISION` (`main` by default), such as `commands.json` (every
 * command, with the positionals and options `cf <command> --help` shows) or
 * `hand-written-commands.json`. Each file is fetched once per process.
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
