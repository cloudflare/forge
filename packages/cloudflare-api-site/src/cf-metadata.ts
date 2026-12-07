import sitePackage from '../package.json' with { type: 'json' };

const CF_REPOSITORY_URL = new URL('https://raw.githubusercontent.com/cloudflare/cf/');
const CF_METADATA_DIRECTORY = 'packages/cli/src/commands/_generated/_meta/';

/**
 * The cloudflare/cf tag of the cf version the site depends on, such as
 * `cf@1.0.0-beta.27`, so the metadata matches the CLI the site pins.
 */
export function cfRevision(version: string = sitePackage.dependencies.cf): string {
  return `cf@${version}`;
}

export function cfMetadataUrl(file: string, revision: string = cfRevision()): URL {
  return new URL(`${encodeURIComponent(revision)}/${CF_METADATA_DIRECTORY}${file}`, CF_REPOSITORY_URL);
}

const requests = new Map<string, Promise<unknown>>();

/**
 * Fetches one of cf's command metadata files from cloudflare/cf at
 * {@link cfRevision}, such as `commands.json` (every command, with the
 * positionals and options `cf <command> --help` shows) or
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
