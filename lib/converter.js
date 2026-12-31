import { parse as parseHtml, serialize as serializeHtml } from 'parse5';
import postcss from 'postcss';
import valueParser from 'postcss-value-parser';
import { init as initializeModuleLexer, parse as parseModuleImports } from 'es-module-lexer';
import { FetchFailure, safeFetch, validateRemoteUrl } from './safe-fetch.js';

await initializeModuleLexer;

const MAX_HTML_BYTES = 5 * 1024 * 1024;
const MAX_ASSET_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 18 * 1024 * 1024;
const MAX_OUTPUT_HTML_BYTES = 28 * 1024 * 1024;
const MAX_RESOURCES = 160;
const MAX_CONCURRENCY = 6;
const MAX_CSS_IMPORT_DEPTH = 5;
const MAX_MODULE_DEPTH = 8;
const MAX_IFRAME_DEPTH = 1;
const RESOURCE_TIMEOUT_MS = 12_000;
const BLOCKED_RESOURCE = Symbol('blocked-resource');
const BLOCKED_DESTINATION_CODES = new Set(['PRIVATE_HOST', 'UNSUPPORTED_PORT', 'UNSUPPORTED_PROTOCOL', 'URL_CREDENTIALS', 'INSECURE_REDIRECT']);

const MIME_BY_EXTENSION = new Map(Object.entries({
  '.avif': 'image/avif',
  '.css': 'text/css',
  '.cjs': 'text/javascript',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.m4a': 'audio/mp4',
  '.mjs': 'text/javascript',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.oga': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}));

function createLimiter(max) {
  let active = 0;
  const queue = [];

  const drain = () => {
    while (active < max && queue.length) {
      const { task, resolve, reject } = queue.shift();
      active += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          drain();
        });
    }
  };

  return (task) => new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    drain();
  });
}

class ByteBudget {
  constructor(limit, committed = 0) {
    this.limit = limit;
    this.committed = committed;
    this.reserved = 0;
    this.waiters = [];
  }

  acquire(maxBytes) {
    return new Promise((resolve) => {
      const request = () => {
        const available = this.limit - this.committed - this.reserved;
        if (available <= 0) {
          if (this.committed >= this.limit) resolve(0);
          else this.waiters.push(request);
          return;
        }
        const grant = Math.min(maxBytes, available);
        this.reserved += grant;
        resolve(grant);
      };
      request();
    });
  }

  release(grant, usedBytes) {
    this.reserved -= grant;
    this.committed += Math.min(grant, usedBytes);
    const waiting = this.waiters.splice(0);
    for (const request of waiting) request();
  }
}

function decodeBody(buffer, contentType = '') {
  const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec(contentType)?.[1] || 'utf-8';
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

function contentTypeOf(headers = {}) {
  const value = headers['content-type'];
  return Array.isArray(value) ? value[0] || '' : String(value || '');
}

function mimeFor(url, headers = {}) {
  const headerType = contentTypeOf(headers).split(';', 1)[0].trim().toLowerCase();
  if (headerType && headerType !== 'application/octet-stream' && headerType !== 'binary/octet-stream') {
    return headerType;
  }
  const path = new URL(url).pathname.toLowerCase();
  const extension = /\.[a-z\d]{1,8}$/.exec(path)?.[0];
  return MIME_BY_EXTENSION.get(extension) || headerType || 'application/octet-stream';
}

function makeDataUri(value, mime, isText = false) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  const type = isText && !/charset\s*=/.test(mime) ? `${mime};charset=utf-8` : mime;
  return `data:${type};base64,${buffer.toString('base64')}`;
}

function stripHash(url) {
  const copy = new URL(url);
  const fragment = copy.hash;
  copy.hash = '';
  return { url: copy.href, fragment };
}

function resolveResource(rawValue, baseUrl) {
  const raw = String(rawValue || '').trim();
  if (!raw || raw.startsWith('#') || /^(?:data|blob|javascript|mailto|tel|about|file):/i.test(raw)) return null;
  let url;
  try {
    url = new URL(raw, baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return stripHash(url.href);
}

function displayUrl(raw) {
  try {
    const url = new URL(raw);
    return `${url.host}${url.pathname}`.slice(0, 160);
  } catch {
    return String(raw).slice(0, 160);
  }
}

function attr(node, name) {
  return node.attrs?.find((item) => item.name.toLowerCase() === name.toLowerCase());
}

function hasAttr(node, name) {
  return Boolean(attr(node, name));
}

function setAttr(node, name, value) {
  const found = attr(node, name);
  if (found) found.value = String(value);
  else node.attrs.push({ name, value: String(value) });
}

function removeAttr(node, name) {
  if (!node.attrs) return;
  const normalized = name.toLowerCase();
  node.attrs = node.attrs.filter((item) => item.name.toLowerCase() !== normalized);
}

function removeNode(node) {
  const parent = node.parentNode;
  if (!parent?.childNodes) return;
  const index = parent.childNodes.indexOf(node);
  if (index >= 0) parent.childNodes.splice(index, 1);
  node.parentNode = null;
}

function replaceNode(oldNode, newNode) {
  const parent = oldNode.parentNode;
  if (!parent?.childNodes) return;
  const index = parent.childNodes.indexOf(oldNode);
  if (index < 0) return;
  newNode.parentNode = parent;
  oldNode.parentNode = null;
  parent.childNodes[index] = newNode;
}

function walk(node, callback) {
  callback(node);
  for (const child of [...(node.childNodes || [])]) walk(child, callback);
  if (node.content) walk(node.content, callback);
}

function findElement(root, name) {
  let found = null;
  walk(root, (node) => {
    if (!found && node.tagName === name) found = node;
  });
  return found;
}

function ensureDocumentStructure(document) {
  let html = document.childNodes?.find((node) => node.tagName === 'html');
  if (!html) {
    html = { nodeName: 'html', tagName: 'html', attrs: [], namespaceURI: 'http://www.w3.org/1999/xhtml', childNodes: [], parentNode: document };
    document.childNodes.push(html);
  }
  let head = html.childNodes.find((node) => node.tagName === 'head');
  if (!head) {
    head = { nodeName: 'head', tagName: 'head', attrs: [], namespaceURI: 'http://www.w3.org/1999/xhtml', childNodes: [], parentNode: html };
    html.childNodes.unshift(head);
  }
  let body = html.childNodes.find((node) => node.tagName === 'body');
  if (!body) {
    body = { nodeName: 'body', tagName: 'body', attrs: [], namespaceURI: 'http://www.w3.org/1999/xhtml', childNodes: [], parentNode: html };
    html.childNodes.push(body);
  }
  return { html, head, body };
}

function textContent(node) {
  if (node.nodeName === '#text') return node.value || '';
  return (node.childNodes || []).map(textContent).join('');
}

function escapeForScriptTag(source) {
  return source.replace(/<\/script/gi, '<\\/script');
}

function escapeForStyleTag(source) {
  return source.replace(/<\/style/gi, '<\\/style');
}

function srcsetCandidates(input) {
  const candidates = [];
  let position = 0;
  while (position < input.length) {
    while (position < input.length && /[\s,]/.test(input[position])) position += 1;
    if (position >= input.length) break;

    const start = position;
    while (position < input.length && !/\s/.test(input[position])) position += 1;
    let url = input.slice(start, position);
    let trailingCommas = 0;
    while (url.endsWith(',')) {
      url = url.slice(0, -1);
      trailingCommas += 1;
    }

    if (trailingCommas) {
      if (url) candidates.push({ url, descriptor: '' });
      continue;
    }

    while (position < input.length && /\s/.test(input[position])) position += 1;
    const descriptorStart = position;
    while (position < input.length && input[position] !== ',') position += 1;
    const descriptor = input.slice(descriptorStart, position).trim();
    if (url) candidates.push({ url, descriptor });
    if (input[position] === ',') position += 1;
  }
  return candidates;
}

function isPublicHtmlType(contentType) {
  const mime = contentType.split(';', 1)[0].trim().toLowerCase();
  return !mime || mime === 'text/html' || mime === 'application/xhtml+xml' || mime === 'application/xml';
}

function readImportMap(document, baseUrl) {
  let importMap = { baseUrl, imports: {}, scopes: {} };
  let found = false;
  let invalid = false;
  walk(document, (node) => {
    if (found || node.tagName !== 'script' || (attr(node, 'type')?.value || '').toLowerCase() !== 'importmap') return;
    found = true;
    try {
      const parsed = JSON.parse((node.childNodes || []).map((child) => child.value || '').join(''));
      importMap = {
        baseUrl,
        imports: parsed?.imports && typeof parsed.imports === 'object' ? parsed.imports : {},
        scopes: parsed?.scopes && typeof parsed.scopes === 'object' ? parsed.scopes : {},
      };
    } catch {
      invalid = true;
    }
  });
  return { importMap, invalid };
}

function matchImportMap(specifier, entries) {
  if (!entries || typeof entries !== 'object') return undefined;
  if (Object.hasOwn(entries, specifier)) return entries[specifier];
  const prefixes = Object.keys(entries)
    .filter((key) => key.endsWith('/') && specifier.startsWith(key))
    .sort((left, right) => right.length - left.length);
  if (!prefixes.length) return undefined;
  const key = prefixes[0];
  const target = entries[key];
  return typeof target === 'string' ? `${target}${specifier.slice(key.length)}` : target;
}

function resolveModuleSpecifier(specifier, referrerUrl, importMap) {
  if (typeof specifier !== 'string' || !specifier) return null;
  if (/^(?:data|blob):/i.test(specifier)) {
    try { return new URL(specifier); } catch { return null; }
  }

  const isUrlLike = /^(?:\.{1,2}(?:\/|$)|\/|[?#]|[a-z][a-z\d+.-]*:)/i.test(specifier);
  let target = specifier;
  let targetBase = referrerUrl;
  if (!isUrlLike) {
    const matchingScopes = Object.keys(importMap?.scopes || {})
      .map((scope) => {
        try { return { url: new URL(scope, importMap.baseUrl).href, entries: importMap.scopes[scope] }; } catch { return null; }
      })
      .filter((scope) => scope && referrerUrl.startsWith(scope.url))
      .sort((left, right) => right.url.length - left.url.length);
    let mapped;
    for (const scope of matchingScopes) {
      mapped = matchImportMap(specifier, scope.entries);
      if (mapped !== undefined) break;
    }
    if (mapped === undefined) mapped = matchImportMap(specifier, importMap?.imports);
    if (typeof mapped !== 'string') return null;
    target = mapped;
    targetBase = importMap?.baseUrl || referrerUrl;
  }

  try { return new URL(target, targetBase); } catch { return null; }
}

function normalizeOptions(options = {}) {
  return {
    scripts: options.scripts !== false,
    styles: options.styles !== false,
    media: options.media !== false,
    frames: options.frames === true,
  };
}

const CONNECTION_HINTS = new Set(['preconnect', 'dns-prefetch', 'prerender']);
const FETCH_HINTS = new Set(['preload', 'modulepreload', 'prefetch']);

function skipJsTrivia(source, index, limit) {
  let i = index;
  while (i < limit) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < limit && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < limit && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      if (i < limit) i += 2;
      continue;
    }
    break;
  }
  return i;
}

function readJsString(source, index, limit) {
  const quote = source[index];
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;
  let i = index + 1;
  let value = '';
  while (i < limit) {
    const ch = source[i];
    if (ch === '\\') {
      const next = source[i + 1];
      if (next === undefined || i + 1 >= limit) return null;
      if (next === '\n') {
        i += 2;
        continue;
      }
      const simple = {
        n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0',
        '\\': '\\', "'": "'", '"': '"', '`': '`',
      };
      if (Object.hasOwn(simple, next)) {
        value += simple[next];
        i += 2;
        continue;
      }
      if (next === 'u' && source[i + 2] === '{') {
        const end = source.indexOf('}', i + 3);
        const code = end > i ? Number.parseInt(source.slice(i + 3, end), 16) : Number.NaN;
        if (!Number.isInteger(code) || code < 0 || code > 0x10ffff || end >= limit) return null;
        value += String.fromCodePoint(code);
        i = end + 1;
        continue;
      }
      if (next === 'u' && /^[\da-f]{4}/i.test(source.slice(i + 2, i + 6))) {
        value += String.fromCharCode(Number.parseInt(source.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      }
      if (next === 'x' && /^[\da-f]{2}/i.test(source.slice(i + 2, i + 4))) {
        value += String.fromCharCode(Number.parseInt(source.slice(i + 2, i + 4), 16));
        i += 4;
        continue;
      }
      value += next;
      i += 2;
      continue;
    }
    if (quote === '`' && ch === '$' && source[i + 1] === '{') return null;
    if (ch === quote) return { value, end: i + 1 };
    if (ch === '\n' && quote !== '`') return null;
    value += ch;
    i += 1;
  }
  return null;
}

function matchIdentifier(source, index, limit, name) {
  if (index < 0 || index + name.length > limit || !source.startsWith(name, index)) return -1;
  const before = source[index - 1];
  const after = source[index + name.length];
  if (before && /[\w$]/.test(before)) return -1;
  if (after && /[\w$]/.test(after)) return -1;
  return index + name.length;
}

function findMatchingBrace(source, start, limit) {
  let depth = 1;
  let i = start;
  while (i < limit) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < limit && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < limit && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i = Math.min(limit, i + 2);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      if (ch !== '`') {
        const parsed = readJsString(source, i, limit);
        i = parsed ? parsed.end : i + 1;
        continue;
      }
      i += 1;
      while (i < limit) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '`') {
          i += 1;
          break;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          i = findMatchingBrace(source, i + 2, limit) + 1;
          continue;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return limit;
}

function tryMatchImportMetaAsset(source, index, limit) {
  let i = matchIdentifier(source, index, limit, 'new');
  if (i < 0) return null;
  i = skipJsTrivia(source, i, limit);
  i = matchIdentifier(source, i, limit, 'URL');
  if (i < 0) return null;
  i = skipJsTrivia(source, i, limit);
  if (source[i] !== '(') return null;
  i = skipJsTrivia(source, i + 1, limit);
  const literal = readJsString(source, i, limit);
  if (!literal) return null;
  i = skipJsTrivia(source, literal.end, limit);
  if (source[i] !== ',') return null;
  i = skipJsTrivia(source, i + 1, limit);
  i = matchIdentifier(source, i, limit, 'import');
  if (i < 0) return null;
  i = skipJsTrivia(source, i, limit);
  if (source[i] !== '.') return null;
  i = skipJsTrivia(source, i + 1, limit);
  i = matchIdentifier(source, i, limit, 'meta');
  if (i < 0) return null;
  i = skipJsTrivia(source, i, limit);
  if (source[i] !== '.') return null;
  i = skipJsTrivia(source, i + 1, limit);
  i = matchIdentifier(source, i, limit, 'url');
  if (i < 0) return null;
  i = skipJsTrivia(source, i, limit);
  if (source[i] !== ')') return null;
  return { start: index, end: i + 1, specifier: literal.value };
}

function collectImportMetaAssetCalls(source, start, limit, found) {
  let i = start;
  while (i < limit) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < limit && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < limit && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i = Math.min(limit, i + 2);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      if (ch !== '`') {
        const parsed = readJsString(source, i, limit);
        i = parsed ? parsed.end : i + 1;
        continue;
      }
      i += 1;
      while (i < limit) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '`') {
          i += 1;
          break;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          const exprEnd = findMatchingBrace(source, i + 2, limit);
          collectImportMetaAssetCalls(source, i + 2, exprEnd, found);
          i = exprEnd + 1;
          continue;
        }
        i += 1;
      }
      continue;
    }
    const call = ch === 'n' ? tryMatchImportMetaAsset(source, i, limit) : null;
    if (call) {
      found.push(call);
      i = call.end;
      continue;
    }
    i += 1;
  }
}

function encodeSrcsetUrl(value) {
  const url = String(value);
  return url.startsWith('data:') ? url.replace(/,/g, '%2C') : url;
}

function parseImportSuffix(suffix) {
  let input = String(suffix || '').trim().replace(/;$/, '').trim();
  const parsed = { layer: undefined, supports: '', media: '' };
  const layerMatch = /^layer(?:\s*\(([^)]*)\))?(?=$|\s)/i.exec(input);
  if (layerMatch) {
    parsed.layer = layerMatch[1] !== undefined ? layerMatch[1].trim() : '';
    input = input.slice(layerMatch[0].length).trim();
  }
  if (/^supports\s*\(/i.test(input)) {
    const open = input.indexOf('(');
    let depth = 0;
    let end = -1;
    for (let i = open; i < input.length; i += 1) {
      if (input[i] === '(') depth += 1;
      else if (input[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end !== -1) {
      parsed.supports = input.slice(open + 1, end).trim();
      input = input.slice(end + 1).trim();
    }
  }
  parsed.media = input;
  return parsed;
}

function normalizeSupports(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.startsWith('(') ? text : `(${text})`;
}

function andMediaQueries(left, right) {
  const first = String(left || '').trim();
  const second = String(right || '').trim();
  if (!first) return second;
  if (!second) return first;
  const leftQueries = first.split(',').map((part) => part.trim()).filter(Boolean);
  const rightQueries = second.split(',').map((part) => part.trim()).filter(Boolean);
  return leftQueries.flatMap((leftQuery) => rightQueries.map((rightQuery) => `${leftQuery} and ${rightQuery}`)).join(', ');
}

function andSupportsConditions(left, right) {
  const first = normalizeSupports(left);
  const second = normalizeSupports(right);
  if (!first) return second;
  if (!second) return first;
  return `${first} and ${second}`;
}

function splitImportPrelude(params) {
  const parsed = valueParser(params);
  const index = parsed.nodes.findIndex((node) => node.type !== 'space' && node.type !== 'comment');
  if (index < 0) return null;
  const urlPart = valueParser.stringify(parsed.nodes[index]);
  const suffix = parsed.nodes.slice(index + 1).map((node) => valueParser.stringify(node)).join('').trim();
  return { urlPart, ...parseImportSuffix(suffix) };
}

function buildImportParams({ urlPart, layer, supports, media }) {
  const parts = [urlPart];
  if (layer === '') parts.push('layer');
  else if (layer) parts.push(`layer(${layer})`);
  if (supports) parts.push(`supports(${supports})`);
  if (media) parts.push(media);
  return parts.join(' ');
}

function mergeImportConditions(child, parentSuffix) {
  const parent = parseImportSuffix(parentSuffix);
  let layer = child.layer;
  let warning = false;
  if (parent.layer === '') warning = true;
  else if (parent.layer) {
    if (child.layer) layer = `${parent.layer}.${child.layer}`;
    else if (child.layer === '') warning = true;
    else layer = parent.layer;
  }
  return {
    params: buildImportParams({
      urlPart: child.urlPart,
      layer,
      supports: andSupportsConditions(parent.supports, child.supports),
      media: andMediaQueries(child.media, parent.media),
    }),
    warning,
  };
}

function nodesWithImportConditions(nodes, suffix) {
  if (!nodes.length) return [];
  const { layer, supports, media } = parseImportSuffix(suffix);
  let current = nodes;
  const wrap = (name, params, children) => {
    const atRule = postcss.atRule({ name, params });
    atRule.append(children);
    return [atRule];
  };
  if (supports) current = wrap('supports', normalizeSupports(supports), current);
  if (media) current = wrap('media', media, current);
  if (layer === '') current = wrap('layer', '', current);
  else if (layer) current = wrap('layer', layer, current);
  return current;
}

export async function convertSite(inputUrl, rawOptions = {}, dependencies = {}) {
  const url = validateRemoteUrl(inputUrl);
  const fetchRemote = dependencies.fetch || safeFetch;
  const options = normalizeOptions(rawOptions);
  const dnsCache = new Map();
  const networkLimit = createLimiter(MAX_CONCURRENCY);
  const records = new Map();
  const rawCache = new Map();
  const overLimitUrls = new Set();
  const warnings = [];
  const report = {
    resourcesFound: 0,
    resourcesInlined: 0,
    resourcesFailed: 0,
    resourcesSkipped: 0,
    resourceBytes: 0,
    pageBytes: 0,
    entries: [],
  };
  const addWarning = (message) => {
    if (warnings.length < 30 && !warnings.includes(message)) warnings.push(message);
  };

  let page;
  try {
    page = await fetchRemote(url, {
      maxBytes: MAX_HTML_BYTES,
      timeoutMs: 18_000,
      dnsCache,
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.7',
    });
  } catch (error) {
    throw error instanceof FetchFailure ? error : new FetchFailure('PAGE_FETCH_FAILED', 'Could not download that page.');
  }
  const pageType = contentTypeOf(page.headers);
  if (!isPublicHtmlType(pageType)) {
    throw new FetchFailure('NOT_HTML', 'That URL did not return an HTML page. Try a webpage rather than a file or API endpoint.');
  }
  report.pageBytes = page.body.length;
  const budget = new ByteBudget(MAX_TOTAL_BYTES, page.body.length);
  if (page.body.length > MAX_TOTAL_BYTES) {
    throw new FetchFailure('PAGE_TOO_LARGE', 'The page itself is too large to package.');
  }

  const noteEntry = (resourceUrl, kind) => {
    let record = records.get(resourceUrl);
    if (record) return record;
    if (records.size >= MAX_RESOURCES) {
      if (!overLimitUrls.has(resourceUrl)) {
        overLimitUrls.add(resourceUrl);
        report.resourcesSkipped += 1;
      }
      addWarning(`The ${MAX_RESOURCES}-resource scan limit was reached; additional assets were left remote.`);
      return { status: 'limit', url: resourceUrl, kind };
    }
    record = { url: resourceUrl, display: displayUrl(resourceUrl), kind, status: 'pending', bytes: 0, mime: '' };
    records.set(resourceUrl, record);
    report.resourcesFound += 1;
    return record;
  };

  const rawFetch = async (resourceUrl, kind, maxBytes = MAX_ASSET_BYTES) => {
    const record = noteEntry(resourceUrl, kind);
    if (record.status === 'limit') return null;
    if (rawCache.has(resourceUrl)) return rawCache.get(resourceUrl);

    const promise = networkLimit(async () => {
      const grant = await budget.acquire(maxBytes);
      if (!grant) {
        record.status = 'skipped';
        record.error = 'Bundle byte budget reached';
        report.resourcesSkipped += 1;
        return null;
      }
      let response;
      try {
        response = await fetchRemote(resourceUrl, {
          maxBytes: grant,
          timeoutMs: RESOURCE_TIMEOUT_MS,
          dnsCache,
          accept: '*/*',
        });
        budget.release(grant, response.body.length);
        report.resourceBytes += response.body.length;
        record.bytes = response.body.length;
        record.mime = mimeFor(response.url, response.headers);
        record.finalUrl = response.url;
        return { ...response, mime: record.mime, record };
      } catch (error) {
        budget.release(grant, 0);
        record.status = 'failed';
        record.error = error instanceof FetchFailure ? error.message : 'Request failed';
        record.errorCode = error instanceof FetchFailure ? error.code : '';
        report.resourcesFailed += 1;
        return null;
      }
    });
    rawCache.set(resourceUrl, promise);
    return promise;
  };

  const markInlined = (record) => {
    if (!record || record.status === 'inlined') return;
    if (record.status === 'failed' || record.status === 'skipped' || record.status === 'limit') return;
    record.status = 'inlined';
    report.resourcesInlined += 1;
  };

  const markProcessingFailure = (record, message) => {
    if (!record || record.status === 'failed' || record.status === 'skipped' || record.status === 'limit') return;
    record.status = 'failed';
    record.error = message;
    report.resourcesFailed += 1;
  };
  const isBlockedDestination = (record) => BLOCKED_DESTINATION_CODES.has(record?.errorCode);

  const fetchDataAsset = async (rawUrl, baseUrl, kind = 'asset') => {
    const resolved = resolveResource(rawUrl, baseUrl);
    if (!resolved) return null;
    const { url: resourceUrl, fragment } = resolved;
    const result = await rawFetch(resourceUrl, kind);
    if (!result) return isBlockedDestination(records.get(resourceUrl)) ? BLOCKED_RESOURCE : null;
    const uri = makeDataUri(result.body, result.mime, result.mime.startsWith('text/'));
    markInlined(result.record);
    return `${uri}${fragment}`;
  };

  function quotedSpecifierBounds(source, start, end) {
    const slice = source.slice(start, end);
    const opener = slice[0];
    if ((opener === '"' || opener === "'" || opener === '`') && slice.length >= 2 && slice.at(-1) === opener) {
      return { start, end, quoted: true };
    }
    const before = source[start - 1];
    const after = source[end];
    if ((before === '"' || before === "'" || before === '`') && after === before) {
      return { start: start - 1, end: end + 1, quoted: true };
    }
    return { start, end, quoted: false };
  }

  function specifierReplacement(source, start, end, value) {
    const bounds = quotedSpecifierBounds(source, start, end);
    return {
      start: bounds.start,
      end: bounds.end,
      // Static import ranges sit inside the quotes; dynamic import() ranges include
      // them. Always emit one quoted string so `import(data:...)` is not produced.
      value: bounds.quoted ? JSON.stringify(value) : value,
    };
  }

  const inlineModuleGraph = async (source, baseUrl, ancestry, depth, importMap) => {
    if (depth > MAX_MODULE_DEPTH) {
      addWarning('A JavaScript module graph went deeper than the scan limit and was left linked.');
      return { source, complete: false, blocked: false, records: new Set() };
    }

    let imports;
    try {
      [imports] = parseModuleImports(source);
    } catch {
      addWarning('A JavaScript module could not be parsed safely and was left linked.');
      return { source, complete: false, blocked: false, records: new Set() };
    }

    const replacements = [];
    const recordsToInline = new Set();
    let complete = true;
    let blocked = false;

    for (const entry of imports) {
      if (entry.type === 'import-meta') continue;
      const specifier = entry.specifier;
      if (typeof specifier !== 'string' || !specifier || entry.glob) {
        addWarning('A module uses a computed or glob import that could not be flattened into the data: page.');
        complete = false;
        continue;
      }
      if (/^data:/i.test(specifier)) continue;

      const target = resolveModuleSpecifier(specifier, baseUrl, importMap);
      if (!target) {
        addWarning('A JavaScript module has an unmapped bare import; its module graph was left linked.');
        complete = false;
        continue;
      }
      if (target.protocol === 'data:') {
        replacements.push(specifierReplacement(source, entry.start, entry.end, `${target.href}`));
        continue;
      }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        addWarning('A JavaScript module imports a non-web resource that could not be bundled.');
        complete = false;
        continue;
      }

      const { url: childUrl, fragment } = stripHash(target.href);
      if (ancestry.has(childUrl)) {
        addWarning('A circular JavaScript module dependency was left linked.');
        complete = false;
        continue;
      }
      const result = await rawFetch(childUrl, 'module');
      if (!result) {
        complete = false;
        if (isBlockedDestination(records.get(childUrl))) blocked = true;
        continue;
      }
      const childPath = new URL(result.url).pathname.toLowerCase();
      const isJson = result.mime === 'application/json' || childPath.endsWith('.json');
      if (result.mime === 'text/html' || result.mime === 'application/xhtml+xml') {
        markProcessingFailure(result.record, 'The server returned HTML instead of a module.');
        complete = false;
        continue;
      }

      let dataUrl;
      if (isJson) {
        dataUrl = makeDataUri(result.body, 'application/json', false);
        recordsToInline.add(result.record);
      } else {
        const looksLikeJavaScript = /^(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/plain)$/.test(result.mime)
          || /\.(?:js|mjs|cjs)$/.test(childPath);
        if (!looksLikeJavaScript) {
          markProcessingFailure(result.record, 'The imported file was not served as JavaScript.');
          complete = false;
          continue;
        }
        const childAncestry = new Set(ancestry);
        childAncestry.add(childUrl);
        const child = await inlineModuleGraph(decodeBody(result.body, contentTypeOf(result.headers)), result.url, childAncestry, depth + 1, importMap);
        if (!child.complete) {
          complete = false;
          blocked ||= child.blocked;
          continue;
        }
        dataUrl = makeDataUri(child.source, 'text/javascript', true);
        for (const record of child.records) recordsToInline.add(record);
        recordsToInline.add(result.record);
      }
      replacements.push(specifierReplacement(source, entry.start, entry.end, `${dataUrl}${fragment}`));
    }

    if (!complete) return { source, complete: false, blocked, records: recordsToInline };
    let rewritten = source;
    for (const replacement of replacements.sort((left, right) => right.start - left.start)) {
      rewritten = `${rewritten.slice(0, replacement.start)}${replacement.value}${rewritten.slice(replacement.end)}`;
    }
    rewritten = await rewriteImportMetaAssets(rewritten, baseUrl);
    return { source: rewritten, complete: true, blocked: false, records: recordsToInline };
  };

  async function rewriteImportMetaAssets(source, moduleUrl) {
    const calls = [];
    collectImportMetaAssetCalls(source, 0, source.length, calls);
    if (!calls.length) return source;
    const replacements = [];
    for (const call of calls) {
      if (!call.specifier || /^(?:data|blob):/i.test(call.specifier)) continue;
      const resolved = resolveResource(call.specifier, moduleUrl);
      const dataUrl = resolved ? await fetchDataAsset(call.specifier, moduleUrl, 'module asset') : null;
      let value;
      if (dataUrl === BLOCKED_RESOURCE) {
        value = 'new URL("data:,")';
        addWarning('A module asset pointed at a non-public address and was removed for safety.');
      } else if (typeof dataUrl === 'string') {
        value = `new URL(${JSON.stringify(dataUrl)})`;
      } else if (resolved) {
        value = `new URL(${JSON.stringify(`${resolved.url}${resolved.fragment}`)})`;
        addWarning('A module asset referenced through import.meta.url could not be inlined, so it was rewritten to its absolute URL.');
      } else {
        continue;
      }
      replacements.push({ start: call.start, end: call.end, value });
    }
    let rewritten = source;
    for (const replacement of replacements.sort((left, right) => right.start - left.start)) {
      rewritten = `${rewritten.slice(0, replacement.start)}${replacement.value}${rewritten.slice(replacement.end)}`;
    }
    return rewritten;
  }

  const decodeCssEscape = (value) => value.replace(/\\([\da-f]{1,6})\s?|\\([^\r\n\f])/gi, (_match, hex, escaped) => {
    if (hex) {
      const codePoint = Number.parseInt(hex.trim(), 16);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\ufffd';
    }
    return escaped || '';
  });

  const getUrlFunctionValue = (node) => {
    const parts = (node.nodes || []).filter((part) => part.type !== 'space' && part.type !== 'comment');
    if (parts.length === 1 && (parts[0].type === 'string' || parts[0].type === 'word')) return decodeCssEscape(parts[0].value);
    return decodeCssEscape(valueParser.stringify(node.nodes || []).trim().replace(/^(["'])(.*)\1$/, '$2'));
  };

  const inlineCssValue = async (value, baseUrl) => {
    const parsed = valueParser(value);
    const replacements = [];
    parsed.walk((node) => {
      if (node.type !== 'function' || node.value.toLowerCase() !== 'url') return;
      const raw = getUrlFunctionValue(node);
      const resolved = resolveResource(raw, baseUrl);
      if (!resolved) return;
      replacements.push((async () => {
        const dataUrl = await fetchDataAsset(raw, baseUrl, 'css asset');
        if (dataUrl === BLOCKED_RESOURCE) {
          node.nodes = [{ type: 'string', quote: '"', value: 'data:,', unclosed: false }];
          addWarning('A non-public CSS asset reference was removed for safety.');
        } else if (dataUrl) {
          node.nodes = [{ type: 'string', quote: '"', value: dataUrl, unclosed: false }];
        }
      })());
      return false;
    });
    await Promise.all(replacements);
    return parsed.toString();
  };

  const cssFromUrl = async (rawUrl, baseUrl, depth, ancestry) => {
    const resolved = resolveResource(rawUrl, baseUrl);
    if (!resolved) return null;
    const resourceUrl = resolved.url;
    if (ancestry.has(resourceUrl)) {
      addWarning('A circular CSS @import was left as a remote reference.');
      return null;
    }
    if (depth > MAX_CSS_IMPORT_DEPTH) {
      addWarning('A deeply nested CSS import was left remote.');
      return null;
    }
    const result = await rawFetch(resourceUrl, 'stylesheet');
    if (!result) return isBlockedDestination(records.get(resourceUrl)) ? BLOCKED_RESOURCE : null;
    const mime = result.mime;
    if (mime === 'text/html' || mime === 'application/xhtml+xml') {
      markProcessingFailure(result.record, 'The server returned HTML instead of a stylesheet.');
      return null;
    }
    const css = decodeBody(result.body, contentTypeOf(result.headers));
    const nextAncestry = new Set(ancestry);
    nextAncestry.add(resourceUrl);
    try {
      const inlined = await inlineCssText(css, result.url, depth, nextAncestry);
      markInlined(result.record);
      return inlined;
    } catch {
      markProcessingFailure(result.record, 'Could not parse or rewrite this stylesheet.');
      return null;
    }
  };

  async function inlineCssText(css, baseUrl, depth = 0, ancestry = new Set()) {
    let root;
    try {
      root = postcss.parse(css, { from: undefined });
    } catch {
      addWarning('Some CSS could not be parsed, so its internal assets were left as remote references.');
      return css;
    }

    const importJobs = [];
    root.walkAtRules('import', (rule) => {
      const parsed = valueParser(rule.params);
      const index = parsed.nodes.findIndex((node) => node.type !== 'space' && node.type !== 'comment');
      if (index < 0) return;
      const token = parsed.nodes[index];
      let rawUrl = '';
      if (token.type === 'string' || token.type === 'word') rawUrl = decodeCssEscape(token.value);
      else if (token.type === 'function' && token.value.toLowerCase() === 'url') rawUrl = getUrlFunctionValue(token);
      if (!rawUrl || !resolveResource(rawUrl, baseUrl)) return;

      const suffix = parsed.nodes.slice(index + 1).map((item) => valueParser.stringify(item)).join('');
      importJobs.push((async () => {
        const imported = await cssFromUrl(rawUrl, baseUrl, depth + 1, ancestry);
        if (imported === BLOCKED_RESOURCE) {
          rule.remove();
          addWarning('A non-public CSS import was removed for safety.');
        } else if (imported !== null) {
          // Browsers refuse @import of data: URLs, so splice the imported rules
          // into this sheet and re-apply layer, supports, and media conditions.
          let importedRoot;
          try {
            importedRoot = postcss.parse(imported, { from: undefined });
          } catch {
            const dataCss = makeDataUri(imported, 'text/css', true);
            rule.params = `url("${dataCss}")${suffix}`;
            addWarning('A CSS import could not be flattened and was kept as a data: URL, which some browsers will not load.');
            return;
          }
          const hoisted = [];
          const body = [];
          let seenOther = false;
          for (const node of importedRoot.nodes || []) {
            if (node.type === 'atrule' && node.name.toLowerCase() === 'charset') continue;
            const leadingImport = !seenOther && node.type === 'atrule' && node.name.toLowerCase() === 'import';
            if (leadingImport) {
              const prelude = splitImportPrelude(node.params);
              if (prelude) {
                const merged = mergeImportConditions(prelude, suffix);
                node.params = merged.params;
                if (merged.warning) addWarning('A nested CSS import was left remote and could not share its parent anonymous layer.');
              }
              hoisted.push(node);
              continue;
            }
            if (node.type !== 'comment') seenOther = true;
            body.push(node);
          }
          rule.replaceWith(...hoisted, ...nodesWithImportConditions(body, suffix));
        }
      })());
    });

    const valueJobs = [];
    root.walkDecls((declaration) => {
      valueJobs.push((async () => {
        declaration.value = await inlineCssValue(declaration.value, baseUrl);
      })());
    });
    await Promise.all([...importJobs, ...valueJobs]);
    return root.toString();
  }

  const findStyleSheetUrl = (node, baseUrl) => {
    const href = attr(node, 'href')?.value;
    return href ? resolveResource(href, baseUrl) : null;
  };

  const processDocument = async (markup, documentUrl, frameDepth = 0) => {
    const document = parseHtml(markup);
    const { head, body } = ensureDocumentStructure(document);
    let effectiveBase = documentUrl;
    let baseTarget = '';
    let foundBase = false;

    const removeBasesAndPolicies = [];
    walk(document, (node) => {
      if (node.tagName === 'base') {
        const href = attr(node, 'href')?.value;
        if (!foundBase && href) {
          try {
            effectiveBase = validateRemoteUrl(new URL(href, documentUrl)).href;
          } catch {
            addWarning('A non-public or unsupported base URL was ignored for safety.');
          }
          baseTarget = attr(node, 'target')?.value || '';
          foundBase = true;
        }
        removeBasesAndPolicies.push(node);
      }
      if (node.tagName === 'meta') {
        const httpEquiv = attr(node, 'http-equiv')?.value?.toLowerCase();
        if (httpEquiv === 'content-security-policy') {
          removeBasesAndPolicies.push(node);
          addWarning('The page had a Content Security Policy meta tag; it was removed so inlined code and assets can run.');
        } else if (httpEquiv === 'refresh') {
          removeBasesAndPolicies.push(node);
          addWarning('An automatic page refresh was removed so the packed page stays in the preview.');
        } else if (hasAttr(node, 'charset') || httpEquiv === 'content-type') {
          removeBasesAndPolicies.push(node);
        }
      }
    });
    for (const node of removeBasesAndPolicies) removeNode(node);

    const baseNode = {
      nodeName: 'base', tagName: 'base',
      attrs: [{ name: 'href', value: effectiveBase }, ...(baseTarget ? [{ name: 'target', value: baseTarget }] : [])],
      namespaceURI: 'http://www.w3.org/1999/xhtml', childNodes: [], parentNode: head,
    };
    head.childNodes.unshift(baseNode);
    const charsetNode = {
      nodeName: 'meta', tagName: 'meta',
      attrs: [{ name: 'charset', value: 'utf-8' }],
      namespaceURI: 'http://www.w3.org/1999/xhtml', childNodes: [], parentNode: head,
    };
    head.childNodes.unshift(charsetNode);
    const { importMap, invalid: invalidImportMap } = readImportMap(document, effectiveBase);
    if (invalidImportMap) addWarning('The page’s import map could not be read; bare JavaScript imports may not be portable.');

    const jobs = [];
    const deferredScripts = [];
    let sourceOrder = 0;
    const elements = [];
    walk(document, (node) => {
      if (node.tagName) elements.push(node);
    });

    for (const node of elements) {
      const tag = node.tagName;
      const nodeOrder = sourceOrder++;

      if (options.styles && attr(node, 'style')?.value) {
        jobs.push((async () => {
          const style = attr(node, 'style');
          style.value = await inlineCssText(style.value, effectiveBase);
        })());
      }

      if (options.styles && tag === 'style') {
        jobs.push((async () => {
          const css = (node.childNodes || []).map((child) => child.value || '').join('');
          const rewritten = await inlineCssText(css, effectiveBase);
          node.childNodes = [{ nodeName: '#text', value: escapeForStyleTag(rewritten), parentNode: node }];
        })());
      }

      if (options.styles && tag === 'link') {
        const rels = (attr(node, 'rel')?.value || '').toLowerCase().split(/\s+/);
        if (rels.includes('stylesheet')) {
          const linkUrl = findStyleSheetUrl(node, effectiveBase);
          if (linkUrl) {
            jobs.push((async () => {
              const css = await cssFromUrl(linkUrl.url, effectiveBase, 0, new Set());
              if (css === BLOCKED_RESOURCE) {
                removeNode(node);
                addWarning('A stylesheet from a non-public destination was removed for safety.');
                return;
              }
              if (css === null) return;
              for (const name of ['href', 'rel', 'integrity', 'crossorigin', 'referrerpolicy', 'as', 'fetchpriority', 'blocking']) removeAttr(node, name);
              node.nodeName = 'style';
              node.tagName = 'style';
              node.childNodes = [{ nodeName: '#text', value: escapeForStyleTag(css), parentNode: node }];
            })());
          }
        } else if (rels.some((rel) => ['icon', 'apple-touch-icon', 'mask-icon'].includes(rel)) && attr(node, 'href')?.value) {
          jobs.push((async () => {
            const dataUrl = await fetchDataAsset(attr(node, 'href').value, effectiveBase, 'icon');
            if (dataUrl === BLOCKED_RESOURCE) {
              removeAttr(node, 'href');
              addWarning('A non-public icon reference was removed for safety.');
            } else if (dataUrl) {
              setAttr(node, 'href', dataUrl);
              for (const name of ['integrity', 'crossorigin', 'referrerpolicy']) removeAttr(node, name);
            }
          })());
        }
      }

      if (tag === 'script' && options.scripts && attr(node, 'src')?.value) {
        const rawSrc = attr(node, 'src').value;
        const resolved = resolveResource(rawSrc, effectiveBase);
        if (resolved) {
          jobs.push((async () => {
            const result = await rawFetch(resolved.url, 'script');
            if (!result) {
              if (isBlockedDestination(records.get(resolved.url))) {
                removeNode(node);
                addWarning('A script from a non-public destination was removed for safety.');
              }
              return;
            }
            if (result.mime === 'text/html' || result.mime === 'application/xhtml+xml') {
              markProcessingFailure(result.record, 'The server returned HTML instead of JavaScript.');
              return;
            }
            const source = decodeBody(result.body, contentTypeOf(result.headers));
            const type = (attr(node, 'type')?.value || '').toLowerCase().trim();
            let scriptText = source;
            let moduleSource = source;
            let moduleRecords = new Set();
            const needsModuleGraph = type === 'module' || /\bimport\s*\(/.test(source);
            if (needsModuleGraph) {
              const rootUrl = stripHash(result.url).url;
              const graph = await inlineModuleGraph(source, result.url, new Set([rootUrl]), 0, importMap);
              if (!graph.complete) {
                if (graph.blocked) {
                  removeNode(node);
                  addWarning('A module that referenced a non-public destination was removed for safety.');
                } else {
                  addWarning('This JavaScript module graph could not be fully bundled, so its original script link was kept.');
                }
                return;
              }
              moduleSource = graph.source;
              scriptText = graph.source;
              moduleRecords = graph.records;
              moduleRecords.add(result.record);
            }
            const wasDeferred = hasAttr(node, 'defer') || hasAttr(node, 'async') || type === 'module';
            scriptText = escapeForScriptTag(scriptText);
            for (const name of ['src', 'integrity', 'crossorigin', 'referrerpolicy', 'fetchpriority', 'async', 'defer']) removeAttr(node, name);
            node.childNodes = [{ nodeName: '#text', value: scriptText, parentNode: node }];
            if (needsModuleGraph) {
              for (const record of moduleRecords) markInlined(record);
              if (/\bimport\.meta\s*\.\s*url\b/.test(moduleSource)) addWarning('A module reads import.meta.url directly; that value changes when the module is inlined.');
            } else {
              markInlined(result.record);
            }
            if (wasDeferred) deferredScripts.push({ node, order: nodeOrder });
          })());
        }
      } else if (tag === 'script' && options.scripts && !attr(node, 'src')) {
        const type = (attr(node, 'type')?.value || '').toLowerCase().trim();
        if (type === 'module') {
          jobs.push((async () => {
            const source = (node.childNodes || []).map((child) => child.value || '').join('');
            const graph = await inlineModuleGraph(source, effectiveBase, new Set(), 0, importMap);
            if (!graph.complete) {
              if (graph.blocked) {
                removeNode(node);
                addWarning('An inline module that referenced a non-public destination was removed for safety.');
              } else {
                addWarning('An inline JavaScript module has imports that could not be fully bundled.');
              }
              return;
            }
            if (graph.source === source && !graph.records.size) return;
            node.childNodes = [{ nodeName: '#text', value: escapeForScriptTag(graph.source), parentNode: node }];
            for (const record of graph.records) markInlined(record);
            if (/\bimport\.meta\s*\.\s*url\b/.test(graph.source)) addWarning('A module reads import.meta.url directly; that value changes when the module is inlined.');
          })());
        }
      }

      if (options.media) {
        const mediaAttrs = [];
        if (['img', 'source', 'audio', 'video', 'track', 'embed'].includes(tag)) mediaAttrs.push('src');
        if (tag === 'input' && (attr(node, 'type')?.value || '').toLowerCase() === 'image') mediaAttrs.push('src');
        if (tag === 'video') mediaAttrs.push('poster');
        if (tag === 'object') mediaAttrs.push('data');
        if (['body', 'table', 'tr', 'td', 'th'].includes(tag)) mediaAttrs.push('background');
        for (const name of mediaAttrs) {
          const value = attr(node, name)?.value;
          if (!value) continue;
          jobs.push((async () => {
            const dataUrl = await fetchDataAsset(value, effectiveBase, `media (${tag}.${name})`);
            if (dataUrl === BLOCKED_RESOURCE) {
              removeAttr(node, name);
              addWarning('A non-public media reference was removed for safety.');
            } else if (dataUrl) setAttr(node, name, dataUrl);
          })());
        }
        if (tag === 'img' || tag === 'source') {
          const srcset = attr(node, 'srcset')?.value;
          if (srcset) {
            jobs.push((async () => {
              const candidates = srcsetCandidates(srcset);
              const rewritten = await Promise.all(candidates.map(async ({ url: candidateUrl, descriptor }) => {
                const dataUrl = await fetchDataAsset(candidateUrl, effectiveBase, 'responsive image');
                if (dataUrl === BLOCKED_RESOURCE) {
                  addWarning('A non-public responsive image reference was removed for safety.');
                  return `data:%2C${descriptor ? ` ${descriptor}` : ''}`;
                }
                return `${encodeSrcsetUrl(dataUrl || candidateUrl)}${descriptor ? ` ${descriptor}` : ''}`;
              }));
              if (rewritten.length) setAttr(node, 'srcset', rewritten.join(', '));
            })());
          }
        }
        if (['image', 'use', 'feimage'].includes(tag)) {
          for (const name of ['href', 'xlink:href']) {
            const value = attr(node, name)?.value;
            if (!value) continue;
            jobs.push((async () => {
              const dataUrl = await fetchDataAsset(value, effectiveBase, 'SVG image');
              if (dataUrl === BLOCKED_RESOURCE) {
                removeAttr(node, name);
                addWarning('A non-public SVG reference was removed for safety.');
              } else if (dataUrl) setAttr(node, name, dataUrl);
            })());
          }
        }
      }

      if (tag === 'iframe') {
        if (!options.frames) {
          if (attr(node, 'src')?.value || attr(node, 'srcdoc')?.value) addWarning('Embedded frames are left remote unless the experimental Frames option is enabled.');
        } else if (frameDepth >= MAX_IFRAME_DEPTH) {
          addWarning('Nested frames beyond one level were left remote.');
        } else {
          jobs.push((async () => {
            try {
              let childMarkup;
              let childUrl = effectiveBase;
              if (attr(node, 'srcdoc')?.value) {
                childMarkup = attr(node, 'srcdoc').value;
              } else {
                const resolved = resolveResource(attr(node, 'src')?.value, effectiveBase);
                if (!resolved) return;
                const result = await rawFetch(resolved.url, 'embedded page', MAX_HTML_BYTES);
                if (!result) {
                  if (isBlockedDestination(records.get(resolved.url))) {
                    removeAttr(node, 'src');
                    setAttr(node, 'srcdoc', '');
                    addWarning('An embedded frame from a non-public destination was removed for safety.');
                  }
                  return;
                }
                if (!isPublicHtmlType(contentTypeOf(result.headers))) {
                  markProcessingFailure(result.record, 'The frame did not return an HTML page.');
                  return;
                }
                childMarkup = decodeBody(result.body, contentTypeOf(result.headers));
                childUrl = result.url;
                const childHtml = await processDocument(childMarkup, childUrl, frameDepth + 1);
                setAttr(node, 'srcdoc', childHtml);
                removeAttr(node, 'src');
                markInlined(result.record);
                return;
              }
              const childHtml = await processDocument(childMarkup, childUrl, frameDepth + 1);
              setAttr(node, 'srcdoc', childHtml);
              removeAttr(node, 'src');
            } catch {
              addWarning('An embedded frame could not be packaged and was left as-is.');
            }
          })());
        }
      }
    }

    await Promise.all(jobs);
    let removedNetworkHints = 0;
    const hintNodes = [];
    walk(document, (node) => {
      if (node.tagName !== 'link') return;
      const rels = (attr(node, 'rel')?.value || '').toLowerCase().split(/\s+/).filter(Boolean);
      if (!rels.length || !rels.every((rel) => CONNECTION_HINTS.has(rel) || FETCH_HINTS.has(rel))) return;
      hintNodes.push({ node, rels });
    });
    for (const { node, rels } of hintNodes) {
      const fetches = rels.some((rel) => FETCH_HINTS.has(rel));
      if (fetches) {
        const resolved = resolveResource(attr(node, 'href')?.value, effectiveBase);
        if (records.get(resolved?.url)?.status !== 'inlined') continue;
      }
      removeNode(node);
      removedNetworkHints += 1;
    }
    if (removedNetworkHints) {
      addWarning('Network hints such as preload and preconnect were removed when they would make the packed page contact the original site again.');
    }
    for (const entry of deferredScripts.sort((a, b) => a.order - b.order)) {
      removeNode(entry.node);
      entry.node.parentNode = body;
      body.childNodes.push(entry.node);
    }
    return serializeHtml(document);
  };

  const html = await processDocument(decodeBody(page.body, pageType), page.url);
  const htmlBytes = Buffer.byteLength(html);
  if (htmlBytes > MAX_OUTPUT_HTML_BYTES) {
    throw new FetchFailure('OUTPUT_TOO_LARGE', 'The packed page exceeded the output-size limit. Try turning off media or one of the other inclusion options.');
  }
  const titleNode = findElement(parseHtml(html), 'title');
  const title = titleNode ? textContent(titleNode).trim().replace(/\s+/g, ' ').slice(0, 120) : '';
  const includeDataUrl = dependencies.includeDataUrl !== false;
  const dataUrl = includeDataUrl ? makeDataUri(html, 'text/html', true) : undefined;
  const dataUriCharacters = 'data:text/html;charset=utf-8;base64,'.length + (4 * Math.ceil(htmlBytes / 3));

  for (const record of records.values()) {
    if (record.status === 'pending') {
      record.status = 'skipped';
      record.error = 'Left as a remote reference';
      report.resourcesSkipped += 1;
    }
  }

  const entries = [...records.values()]
    .slice(0, 80)
    .map(({ url: resourceUrl, display, kind, status, bytes, mime, error }) => ({
      url: display || displayUrl(resourceUrl),
      kind,
      status,
      bytes,
      mime,
      ...(error ? { error } : {}),
    }));

  report.entries = entries;
  report.resourcesFound = records.size + overLimitUrls.size;
  return {
    title: title || new URL(page.url).hostname,
    originalUrl: page.url,
    html,
    ...(dataUrl ? { dataUrl } : {}),
    htmlBytes,
    dataUriCharacters,
    assets: report,
    warnings,
    options,
    limits: {
      maxBundleBytes: MAX_TOTAL_BYTES,
      maxOutputHtmlBytes: MAX_OUTPUT_HTML_BYTES,
      maxResourceBytes: MAX_ASSET_BYTES,
      maxResources: MAX_RESOURCES,
    },
  };
}
