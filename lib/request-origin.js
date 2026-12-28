import net from 'node:net';
import { isPublicIp } from './safe-fetch.js';

function canonicalHost(host) {
  return String(host || '').trim().toLowerCase().replace(/:(?:80|443)$/, '');
}

export function hostnameFromHostHeader(hostHeader) {
  const value = String(hostHeader || '').trim().toLowerCase();
  if (!value) return '';
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? value : value.slice(1, end);
  }
  return value.replace(/:\d+$/, '');
}

export function isLocalHopHost(hostHeader) {
  const host = hostnameFromHostHeader(hostHeader);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (net.isIP(host)) return !isPublicIp(host);
  return !host.includes('.');
}

function lastForwardedHost(header) {
  const parts = String(header || '').split(',').map((part) => part.trim()).filter(Boolean);
  return canonicalHost(parts.at(-1) || '');
}

export function isSameOriginRequest(request) {
  const origin = request.headers?.origin;
  if (!origin) return true;
  let originHost;
  try {
    originHost = canonicalHost(new URL(origin).host);
  } catch {
    return false;
  }
  const host = canonicalHost(request.headers?.host);
  if (host && originHost === host) return true;
  // Only a local reverse proxy sees a loopback Host. Trust the last
  // X-Forwarded-Host value in that case; the first value is client-controlled
  // when a proxy appends instead of replacing the header.
  if (!isLocalHopHost(request.headers?.host)) return false;
  const forwarded = lastForwardedHost(request.headers?.['x-forwarded-host']);
  return Boolean(forwarded) && originHost === forwarded;
}
