import { isIP } from 'node:net';

export const npmPublicOrigin = 'https://registry.npmjs.org';
/** The authenticated client supplies an origin, never credentials or a repository-controlled URL. */
export function packageOrigin(input: string): string {
  let url: URL;
  try { url = new URL(input); } catch { throw Error('INVALID_PACKAGE_ORIGIN'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.origin.length > 300 || !url.hostname || isIP(url.hostname) && url.hostname === '0.0.0.0') throw Error('INVALID_PACKAGE_ORIGIN');
  return url.origin;
}
