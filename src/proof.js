// Where the developer may put their claim code, checked in this order (first hit wins):
//   1. app_store_description   the app's App Store description   (from a FRESH lookup)
//   2. app_store_whats_new     the "What's New" text of the current version
//   3. website                 the developer website (sellerUrl from the App Store): its HTML
//   4. well_known              https://{that host}/.well-known/shipped.txt (plain text)
// Only the App Store names the website, so a developer can only point at a site they set there.
// Fail closed: a page that cannot be read is simply "not found there"; nothing is ever approved
// on a failed or partial read. The App Store itself being unreadable is handled by the caller.

import { textHasCode } from './claim.js';
import { WELL_KNOWN_PATH } from './constants.js';

export const PLACES = ['app_store_description', 'app_store_whats_new', 'website', 'well_known'];

/** The well-known URL for a seller URL (always https), or null. */
export function wellKnownUrl(sellerUrl) {
  try {
    const u = new URL(sellerUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `https://${u.hostname}${WELL_KNOWN_PATH}`;
  } catch {
    return null;
  }
}

/**
 * app = the lookup result (description, releaseNotes, sellerUrl); web = makeWeb() or a fake.
 * -> { found: true, where, url? } | { found: false, checked: [{ where, status, url? }], website }
 *    website: 'none' (the app lists no website) | 'checked'
 */
export async function findClaimCode({ app, code, web }) {
  const checked = [];
  if (textHasCode(app.description, code)) return { found: true, where: 'app_store_description' };
  checked.push({ where: 'app_store_description', status: 'no_code' });
  if (textHasCode(app.releaseNotes, code)) return { found: true, where: 'app_store_whats_new' };
  checked.push({ where: 'app_store_whats_new', status: 'no_code' });

  if (!app.sellerUrl) return { found: false, checked, website: 'none' };

  const targets = [
    { where: 'website', url: app.sellerUrl },
    { where: 'well_known', url: wellKnownUrl(app.sellerUrl) },
  ];
  for (const t of targets) {
    if (!t.url) {
      checked.push({ where: t.where, status: 'blocked', url: null });
      continue;
    }
    let page;
    try {
      page = await web.fetchText(t.url);
    } catch (err) {
      const reason = err && ['blocked', 'unreachable', 'bad_status'].includes(err.reason) ? err.reason : 'unreachable';
      checked.push({ where: t.where, status: reason, url: t.url });
      continue;
    }
    if (page && typeof page.text === 'string' && textHasCode(page.text, code)) return { found: true, where: t.where, url: t.url };
    checked.push({ where: t.where, status: 'no_code', url: t.url });
  }
  return { found: false, checked, website: 'checked' };
}
