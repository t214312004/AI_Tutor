const dns = require('node:dns');
const https = require('node:https');
const { BlockList, isIP } = require('node:net');

const privateAddresses = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) privateAddresses.addSubnet(address, prefix);
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) privateAddresses.addSubnet(address, prefix, 'ipv6');

const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
const imageTypes = new Set([
  'image/avif', 'image/bmp', 'image/gif', 'image/jpeg', 'image/png', 'image/svg+xml',
  'image/vnd.microsoft.icon', 'image/webp', 'image/x-icon',
]);
const maxImageBytes = 8 * 1024 * 1024;

function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !privateAddresses.check(address);
  return family === 6 && globalIPv6.check(address, 'ipv6') && !privateAddresses.check(address, 'ipv6');
}

function publicImageUrl(raw) {
  const url = new URL(raw);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const publicHost = isIP(host)
    ? isPublicAddress(host)
    : host.includes('.') && !/(?:^|\.)(?:localhost|local|internal|intranet|lan|home\.arpa|localdomain)$/.test(host);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !publicHost) {
    throw Error('Invalid whiteboard image address');
  }
  return url;
}

function lookupPublic(host, options, callback) {
  // Pass only checked addresses to the actual socket. Chromium never resolves this URL itself.
  dns.lookup(host, { ...options, all: true }, (error, records) => {
    if (error) return callback(error);
    const addresses = records.filter(({ address }) => isPublicAddress(address));
    if (!addresses.length) return callback(Error('No public whiteboard image address'));
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

function downloadImage(url, signal, redirects = 3) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      agent: false,
      lookup: lookupPublic,
      signal,
      headers: { Accept: 'image/*' },
    }, async (incoming) => {
      try {
        if (redirects && [301, 302, 303, 307, 308].includes(incoming.statusCode) && incoming.headers.location) {
          incoming.destroy();
          const next = publicImageUrl(new URL(incoming.headers.location, url));
          resolve(await downloadImage(next, signal, redirects - 1));
          return;
        }
        const type = (incoming.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
        if (incoming.statusCode !== 200 || !imageTypes.has(type) ||
            Number(incoming.headers['content-length']) > maxImageBytes) {
          throw Error('Invalid whiteboard image response');
        }
        let size = 0;
        const chunks = [];
        for await (const chunk of incoming) {
          size += chunk.length;
          if (size > maxImageBytes) throw Error('Whiteboard image is too large');
          chunks.push(chunk);
        }
        resolve(new Response(Buffer.concat(chunks), {
          headers: { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' },
        }));
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function boardImageHandler(closedSignal) {
  let active = 0;
  let total = 0;
  return async (request) => {
    if (request.method !== 'GET' || active >= 6 || total >= 32) return new Response(null, { status: 403 });
    active++;
    total++;
    try {
      const signal = AbortSignal.any([closedSignal, AbortSignal.timeout(8000)]);
      return await downloadImage(publicImageUrl(request.url), signal);
    } catch {
      return new Response(null, { status: 502 });
    } finally {
      active--;
    }
  };
}

module.exports = { boardImageHandler };
