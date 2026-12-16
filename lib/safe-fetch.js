import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';

const MAX_URL_LENGTH = 4096;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DNS_CACHE_TTL_MS = 30_000;

export class FetchFailure extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'FetchFailure';
    this.code = code;
    Object.assign(this, details);
  }
}

function parseIPv4(address) {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map(Number);
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return octets;
}

function ipv6ToBigInt(address) {
  let source = address.toLowerCase().split('%')[0];
  if (source.includes('.')) {
    const lastColon = source.lastIndexOf(':');
    const v4 = parseIPv4(source.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    source = `${source.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = source.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const fillCount = 8 - left.length - right.length;
  if ((halves.length === 1 && fillCount !== 0) || (halves.length === 2 && fillCount < 1)) return null;
  const groups = [...left, ...Array(fillCount).fill('0'), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[\da-f]{1,4}$/i.test(group))) return null;
  return groups.reduce((value, group) => (value << 16n) | BigInt(`0x${group}`), 0n);
}

function matchesV6Prefix(value, network, bits) {
  const shift = 128n - BigInt(bits);
  return (value >> shift) === (network >> shift);
}

export function isPublicIp(address) {
  const family = address.includes(':') ? 6 : 4;
  if (family === 4) {
    const octets = parseIPv4(address);
    if (!octets) return false;
    const [a, b, c] = octets;

    // Exclude private, loopback, link-local, shared, documentation, benchmark,
    // multicast, and reserved IPv4 ranges. Only globally routable addresses pass.
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && c === 0) return false;
    if (a === 192 && b === 0 && c === 2) return false;
    if (a === 192 && b === 88 && c === 99) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a === 255 && b === 255 && c === 255) return false;
    return true;
  }

  const value = ipv6ToBigInt(address);
  if (value === null) return false;
  const mappedPrefix = value >> 32n;
  if (mappedPrefix === 0xffffn) {
    const v4 = [
      Number((value >> 24n) & 255n),
      Number((value >> 16n) & 255n),
      Number((value >> 8n) & 255n),
      Number(value & 255n),
    ].join('.');
    return isPublicIp(v4);
  }

  // Accept only global-unicast 2000::/3; omit special-purpose and documentation
  // allocations that are not safe destinations for a public fetch service.
  if (!matchesV6Prefix(value, 0x20000000000000000000000000000000n, 3)) return false;
  if (matchesV6Prefix(value, 0x20010000000000000000000000000000n, 23)) return false;
  if (matchesV6Prefix(value, 0x20010db8000000000000000000000000n, 32)) return false;
  if (matchesV6Prefix(value, 0x20020000000000000000000000000000n, 16)) return false;
  if (matchesV6Prefix(value, 0x3fff0000000000000000000000000000n, 20)) return false;
  return true;
}

function hostnameWithoutBrackets(url) {
  return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

export function validateRemoteUrl(input) {
  const raw = input instanceof URL ? input.href : String(input ?? '').trim();
  if (!raw || raw.length > MAX_URL_LENGTH) {
    throw new FetchFailure('INVALID_URL', 'Enter a URL shorter than 4,096 characters.');
  }

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchFailure('INVALID_URL', 'That does not look like a valid URL.');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchFailure('UNSUPPORTED_PROTOCOL', 'Only public HTTP and HTTPS pages can be scanned.');
  }
  if (url.username || url.password) {
    throw new FetchFailure('URL_CREDENTIALS', 'Remove the username or password from the URL before scanning.');
  }

  const host = hostnameWithoutBrackets(url);
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.test')) {
    throw new FetchFailure('PRIVATE_HOST', 'Local and private network addresses are not allowed.');
  }
  if (!host.includes('.') && !netIsIP(host)) {
    throw new FetchFailure('PRIVATE_HOST', 'Use a public website hostname, such as example.com.');
  }

  const expectedPort = url.protocol === 'https:' ? '443' : '80';
  if (url.port && url.port !== expectedPort) {
    throw new FetchFailure('UNSUPPORTED_PORT', 'For safety, only standard web ports 80 and 443 are supported.');
  }

  if (netIsIP(host) && !isPublicIp(host)) {
    throw new FetchFailure('PRIVATE_HOST', 'That IP address is not globally routable.');
  }
  url.hash = '';
  return url;
}

function netIsIP(host) {
  // URL.hostname includes brackets for IPv6 literals; callers strip them first.
  const { isIP } = netModule;
  return isIP(host);
}

import netModule from 'node:net';

async function resolvePublicAddress(host, cache) {
  if (netIsIP(host)) {
    if (!isPublicIp(host)) throw new FetchFailure('PRIVATE_HOST', 'The destination IP is not globally routable.');
    return { address: host, family: netIsIP(host) };
  }

  const now = Date.now();
  const cached = cache?.get(host);
  if (cached && cached.expiresAt > now) return cached.address;

  let records;
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch (error) {
    throw new FetchFailure('DNS_FAILED', `Could not resolve ${host}.`, { cause: error });
  }
  if (!records.length || records.some((record) => !isPublicIp(record.address))) {
    throw new FetchFailure('PRIVATE_HOST', 'The hostname resolves to a private or non-routable address.');
  }

  const address = records[0];
  cache?.set(host, { address, expiresAt: now + DNS_CACHE_TTL_MS });
  return address;
}

function contentDecoder(response) {
  const encoding = String(response.headers['content-encoding'] || 'identity').toLowerCase().trim();
  if (!encoding || encoding === 'identity') return response;
  if (encoding === 'gzip' || encoding === 'x-gzip') return response.pipe(zlib.createGunzip());
  if (encoding === 'deflate') return response.pipe(zlib.createInflate());
  if (encoding === 'br') return response.pipe(zlib.createBrotliDecompress());
  throw new FetchFailure('UNSUPPORTED_ENCODING', `The site used an unsupported encoding (${encoding}).`);
}

function requestOnce(url, address, { maxBytes, timeoutMs, accept }) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const hostname = hostnameWithoutBrackets(url);
    const family = address.family;
    const pinnedLookup = (_hostname, options, callback) => {
      const record = { address: address.address, family };
      if (options?.all) callback(null, [record]);
      else callback(null, record.address, record.family);
    };

    const request = transport.request({
      protocol: url.protocol,
      hostname,
      port: url.port || undefined,
      path: `${url.pathname || '/'}${url.search}`,
      method: 'GET',
      agent: false,
      lookup: pinnedLookup,
      servername: netIsIP(hostname) ? undefined : hostname,
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; SiteToDataURI/1.0)',
        accept: accept || '*/*',
        'accept-language': 'en-US,en;q=0.8',
        'accept-encoding': 'identity',
        connection: 'close',
      },
    });

    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      request.destroy(new FetchFailure('TIMEOUT', 'The site took too long to respond.'));
    }, timeoutMs);
    timer.unref?.();

    request.on('error', (error) => {
      if (error instanceof FetchFailure) finish(error);
      else finish(new FetchFailure('FETCH_FAILED', error.message || 'Could not connect to the website.', { cause: error }));
    });

    request.on('response', (response) => {
      const status = response.statusCode || 0;
      const headers = response.headers;
      if (REDIRECT_STATUSES.has(status) && headers.location) {
        finish(null, { redirect: headers.location, status, headers });
        response.destroy();
        return;
      }
      if (status < 200 || status >= 300) {
        finish(new FetchFailure('HTTP_STATUS', `The site responded with HTTP ${status}.`, { status }));
        response.destroy();
        return;
      }

      let readable;
      try {
        readable = contentDecoder(response);
      } catch (error) {
        finish(error instanceof FetchFailure ? error : new FetchFailure('DECOMPRESSION_FAILED', 'Could not decode the response.'));
        response.destroy();
        return;
      }

      const chunks = [];
      let total = 0;
      readable.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          finish(new FetchFailure('RESOURCE_TOO_LARGE', `A response exceeded the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`, { maxBytes }));
          readable.destroy();
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      readable.on('error', (error) => {
        finish(error instanceof FetchFailure ? error : new FetchFailure('DECOMPRESSION_FAILED', 'The site sent a damaged or unsupported response.', { cause: error }));
      });
      readable.on('end', () => {
        finish(null, {
          status,
          headers,
          body: Buffer.concat(chunks, total),
        });
      });
    });

    request.end();
  });
}

export async function safeFetch(input, options = {}) {
  const {
    maxBytes = 8 * 1024 * 1024,
    timeoutMs = 12_000,
    maxRedirects = 5,
    dnsCache = new Map(),
  } = options;
  let current = validateRemoteUrl(input);
  const originalProtocol = current.protocol;
  const seen = new Set();

  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    const key = current.href;
    if (seen.has(key)) throw new FetchFailure('REDIRECT_LOOP', 'The site got stuck in a redirect loop.');
    seen.add(key);

    const host = hostnameWithoutBrackets(current);
    const address = await resolvePublicAddress(host, dnsCache);
    const response = await requestOnce(current, address, { maxBytes, timeoutMs, accept: options.accept });
    if (!response.redirect) return { ...response, url: current.href };

    if (redirects === maxRedirects) throw new FetchFailure('TOO_MANY_REDIRECTS', 'The site redirected too many times.');
    let next;
    try {
      next = validateRemoteUrl(new URL(response.redirect, current));
    } catch (error) {
      if (error instanceof FetchFailure) throw error;
      throw new FetchFailure('INVALID_REDIRECT', 'The site returned an invalid redirect.');
    }
    if (originalProtocol === 'https:' && next.protocol === 'http:') {
      throw new FetchFailure('INSECURE_REDIRECT', 'The secure page tried to redirect to an insecure HTTP address.');
    }
    current = next;
  }

  throw new FetchFailure('TOO_MANY_REDIRECTS', 'The site redirected too many times.');
}
