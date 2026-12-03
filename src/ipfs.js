// IPFS through Filebase's IPFS RPC API: POST https://rpc.filebase.io/api/v0/add with
// "Authorization: Bearer <FILEBASE_IPFS_TOKEN>" and the file as multipart field "file".
// The answer is { Name, Hash, Size }; Hash is the CID. The token is only ever sent as that header.
// `fetchImpl` is injected; tests never touch the network.

import { DESCRIPTION_SUFFIX, FILEBASE_ADD_URL, IMAGE_MAX_BYTES, IPFS_GATEWAY } from './constants.js';
import { isAppIcon } from './appstore.js';

export class IpfsError extends Error {}

const CID = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{20,})$/;

export function makeIpfs({ token, fetchImpl = globalThis.fetch, timeoutMs = 15_000 }) {
  async function add(bytes, filename, contentType) {
    if (!token) throw new IpfsError('FILEBASE_IPFS_TOKEN is not set');
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: contentType }), filename);
    let res;
    try {
      res = await fetchImpl(FILEBASE_ADD_URL, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new IpfsError('ipfs upload: network');
    }
    let json = null;
    try {
      // the RPC may answer NDJSON (one line per file); the last line is the file itself
      const text = await res.text();
      const lines = text.trim().split('\n').filter(Boolean);
      json = JSON.parse(lines[lines.length - 1]);
    } catch {
      json = null;
    }
    if (!res.ok || !json || typeof json.Hash !== 'string' || !CID.test(json.Hash)) throw new IpfsError(`ipfs upload: status ${res.status}`);
    return json.Hash;
  }

  async function fetchImage(url) {
    if (!isAppIcon(url)) throw new IpfsError('app icon is not on an Apple image host (mzstatic.com)');
    let res;
    try {
      // no redirects: a redirect could leave mzstatic.com
      res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new IpfsError('app icon: network');
    }
    if (!res.ok) throw new IpfsError(`app icon: status ${res.status}`);
    const type = String((res.headers && res.headers.get && res.headers.get('content-type')) || 'image/jpeg').split(';')[0].trim();
    if (!/^image\/(jpeg|png|webp|gif)$/.test(type)) throw new IpfsError('app icon is not an image');
    const bytes = Buffer.from(await res.arrayBuffer());
    if (!bytes.length || bytes.length > IMAGE_MAX_BYTES) throw new IpfsError('app icon is empty or too big');
    return { bytes, type };
  }

  return {
    add,
    /**
     * Image + metadata JSON for one app's coin. -> { image, uri, metadata }.
     * app = { id, name, icon } (icon: the 512 px App Store icon), symbol = the ticker, siteUrl = https://host.
     */
    async uploadCoin({ app, symbol, siteUrl }) {
      const img = await fetchImage(app.icon);
      const ext = img.type.split('/')[1].replace('jpeg', 'jpg');
      const imageCid = await add(img.bytes, `${app.id}.${ext}`, img.type);
      const image = `${IPFS_GATEWAY}${imageCid}`;
      const metadata = metadataFor({ app, symbol, siteUrl, image });
      const uriCid = await add(Buffer.from(JSON.stringify(metadata), 'utf8'), `${app.id}.json`, 'application/json');
      return { image, uri: `${IPFS_GATEWAY}${uriCid}`, metadata };
    },
  };
}

export function metadataFor({ app, symbol, siteUrl, image }) {
  return {
    name: app.name,
    symbol,
    description: `${app.name} on SHIPPED. ${DESCRIPTION_SUFFIX}`,
    image,
    showName: true,
    createdOn: siteUrl,
    website: `${siteUrl}/a/${app.id}`,
    twitter: '',
    telegram: '',
  };
}
