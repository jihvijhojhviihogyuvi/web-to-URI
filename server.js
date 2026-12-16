import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertSite } from './lib/converter.js';
import { FetchFailure } from './lib/safe-fetch.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 3000);
const MAX_JSON_BYTES = 64 * 1024;
const MAX_CONCURRENT_CONVERSIONS = 3;
let activeConversions = 0;

const CONTENT_TYPES = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.txt', 'text/plain; charset=utf-8'],
]);

function setHeaders(response, contentType) {
  response.setHeader('Content-Type', contentType);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  response.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; '));
}

function json(response, status, value) {
  if (response.destroyed || response.writableEnded) return;
  const body = JSON.stringify(value);
  setHeaders(response, 'application/json; charset=utf-8');
  response.statusCode = status;
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Length', Buffer.byteLength(body));
  response.end(body);
}

async function readJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_JSON_BYTES) {
      const error = new Error('Request body is too large.');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('Send a valid JSON request body.');
    error.statusCode = 400;
    throw error;
  }
}

function sameOriginRequest(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const forwardedHost = String(request.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const expectedHost = forwardedHost || request.headers.host || '';
    return parsed.host.toLowerCase() === expectedHost.toLowerCase();
  } catch {
    return false;
  }
}

function errorMessage(error) {
  if (error.code === 'FETCH_FAILED' || error.code === 'DNS_FAILED') {
    return 'Could not reach that website. It may block automated scans, or it may be unreachable from the scanner’s network. Try a different public URL.';
  }
  if (error.code === 'TIMEOUT') {
    return 'The website took too long to respond. Try again, or test a smaller and faster page.';
  }
  return error.message || 'The scan could not be completed.';
}

function errorStatus(error) {
  if (error.statusCode) return error.statusCode;
  switch (error.code) {
    case 'INVALID_URL':
    case 'UNSUPPORTED_PROTOCOL':
    case 'URL_CREDENTIALS':
    case 'PRIVATE_HOST':
    case 'UNSUPPORTED_PORT':
    case 'INVALID_REDIRECT':
    case 'INSECURE_REDIRECT':
      return 400;
    case 'NOT_HTML':
      return 422;
    case 'PAGE_TOO_LARGE':
    case 'RESOURCE_TOO_LARGE':
    case 'OUTPUT_TOO_LARGE':
      return 413;
    case 'TIMEOUT':
      return 504;
    case 'HTTP_STATUS':
      return 422;
    default:
      return 502;
  }
}

async function handleApi(request, response, pathname) {
  if (pathname === '/api/health' && request.method === 'GET') {
    json(response, 200, { ok: true, name: 'site-to-data-uri' });
    return;
  }
  if (pathname !== '/api/convert') {
    json(response, 404, { error: 'Not found.' });
    return;
  }
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    json(response, 405, { error: 'Use POST to scan a page.' });
    return;
  }
  if (!sameOriginRequest(request)) {
    json(response, 403, { error: 'Cross-origin requests are not allowed.' });
    return;
  }
  if (activeConversions >= MAX_CONCURRENT_CONVERSIONS) {
    json(response, 429, { error: 'The scanner is busy right now. Try again in a few seconds.' });
    return;
  }

  activeConversions += 1;
  try {
    const payload = await readJson(request);
    if (typeof payload.url !== 'string' || !payload.url.trim()) {
      json(response, 400, { error: 'Enter a website URL to scan.' });
      return;
    }
    const result = await convertSite(payload.url, payload.options || {}, { includeDataUrl: false });
    json(response, 200, result);
  } catch (error) {
    json(response, errorStatus(error), {
      error: errorMessage(error),
      code: error.code || 'REQUEST_FAILED',
    });
  } finally {
    activeConversions -= 1;
  }
}

async function serveStatic(request, response, pathname) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.setHeader('Allow', 'GET, HEAD');
    setHeaders(response, 'text/plain; charset=utf-8');
    response.statusCode = 405;
    response.end('Method not allowed.');
    return;
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    setHeaders(response, 'text/plain; charset=utf-8');
    response.statusCode = 400;
    response.end('Bad request.');
    return;
  }
  const relative = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const candidate = path.resolve(PUBLIC_DIR, relative);
  if (candidate !== PUBLIC_DIR && !candidate.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    setHeaders(response, 'text/plain; charset=utf-8');
    response.statusCode = 404;
    response.end('Not found.');
    return;
  }

  try {
    const body = await readFile(candidate);
    setHeaders(response, CONTENT_TYPES.get(path.extname(candidate)) || 'application/octet-stream');
    response.statusCode = 200;
    const extension = path.extname(candidate).toLowerCase();
    response.setHeader('Cache-Control', ['.html', '.js', '.css'].includes(extension) ? 'no-store' : 'public, max-age=300');
    response.setHeader('Content-Length', body.length);
    response.end(request.method === 'HEAD' ? undefined : body);
  } catch {
    setHeaders(response, 'text/plain; charset=utf-8');
    response.statusCode = 404;
    response.end('Not found.');
  }
}

const server = http.createServer(async (request, response) => {
  let pathname;
  try {
    pathname = new URL(request.url || '/', 'http://localhost').pathname;
  } catch {
    setHeaders(response, 'text/plain; charset=utf-8');
    response.statusCode = 400;
    response.end('Bad request.');
    return;
  }
  if (pathname.startsWith('/api/')) {
    await handleApi(request, response, pathname);
    return;
  }
  await serveStatic(request, response, pathname);
});

server.requestTimeout = 30_000;
server.headersTimeout = 10_000;
server.keepAliveTimeout = 5_000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Site to Data URI is listening on 0.0.0.0:${PORT}`);
});
