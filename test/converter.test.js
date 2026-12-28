import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseHtml } from 'parse5';
import { parse as parseModuleImports } from 'es-module-lexer';
import { convertSite } from '../lib/converter.js';
import { FetchFailure } from '../lib/safe-fetch.js';

const pageUrl = 'https://example.com/';
const fixtures = new Map([
  [pageUrl, {
    type: 'text/html; charset=utf-8',
    body: '<!doctype html><html><head><title>Fixture page</title><link rel="stylesheet" href="/site.css"><script defer src="/app.js"></script><style>.inline { background-image: url("/inline.png") }</style></head><body><main><h1>Hello, packer</h1><img src="/hero.svg"></main></body></html>',
  }],
  ['https://example.com/site.css', {
    type: 'text/css; charset=utf-8',
    body: '@import url("/theme.css") screen; body { background-image: url("/texture.svg") }',
  }],
  ['https://example.com/theme.css', {
    type: 'text/css; charset=utf-8',
    body: '@font-face { font-family: Fixture; src: url("/fixture.woff2") format("woff2") }',
  }],
  ['https://example.com/app.js', {
    type: 'text/javascript; charset=utf-8',
    body: 'window.fixtureReady = true;',
  }],
  ['https://example.com/hero.svg', {
    type: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><circle cx=".5" cy=".5" r=".5"/></svg>',
  }],
  ['https://example.com/inline.png', {
    type: 'image/png',
    body: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  }],
  ['https://example.com/texture.svg', {
    type: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
  }],
  ['https://example.com/fixture.woff2', {
    type: 'font/woff2',
    body: Buffer.from([0, 1, 2, 3, 4, 5]),
  }],
]);

function makeMockFetch(fixturesToUse) {
  return async (input) => {
    const key = input instanceof URL ? input.href : String(input);
    const fixture = fixturesToUse.get(key);
    if (!fixture) throw new Error(`Unexpected fixture request: ${key}`);
    const body = Buffer.isBuffer(fixture.body) ? fixture.body : Buffer.from(fixture.body);
    return {
      status: 200,
      headers: { 'content-type': fixture.type },
      body,
      url: key,
    };
  };
}

function elementsByTag(node, name, output = []) {
  if (node.tagName === name) output.push(node);
  for (const child of node.childNodes || []) elementsByTag(child, name, output);
  return output;
}

function moduleScriptSource(html) {
  const script = elementsByTag(parseHtml(html), 'script')
    .find((node) => (node.attrs || []).some((item) => item.name === 'type' && item.value === 'module'));
  assert.ok(script, 'expected an inlined module script');
  return (script.childNodes || []).map((child) => child.value || '').join('').replace(/<\\\/script/gi, '</script');
}

function assertModuleParses(source) {
  const dir = mkdtempSync(join(tmpdir(), 'site-to-data-uri-'));
  const file = join(dir, 'packed.mjs');
  writeFileSync(file, source);
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr || source);
}

function specifierText(source, entry) {
  const slice = source.slice(entry.start, entry.end);
  return (slice[0] === '"' || slice[0] === "'" || slice[0] === '`') ? slice.slice(1, -1) : slice;
}

test('inlines page CSS, imports, classic scripts, image URLs, and fonts', async () => {
  const result = await convertSite(pageUrl, {}, { fetch: makeMockFetch(fixtures) });

  assert.equal(result.title, 'Fixture page');
  assert.ok(result.dataUrl.startsWith('data:text/html;charset=utf-8;base64,'));
  assert.ok(result.html.includes('window.fixtureReady = true;'));
  assert.ok(result.html.includes('data:text/css;charset=utf-8;base64,'));
  assert.ok(result.html.includes('data:image/png;base64,'));
  const importedCss = [...result.html.matchAll(/data:text\/css;charset=utf-8;base64,([A-Za-z0-9+/=]+)/g)]
    .map((match) => Buffer.from(match[1], 'base64').toString('utf8'))
    .join('\n');
  assert.ok(result.html.includes('data:image/svg+xml;base64,'));
  assert.ok(importedCss.includes('data:font/woff2;base64,'));
  assert.ok(!result.html.includes('<link rel="stylesheet" href="/site.css"'));
  assert.equal(result.assets.resourcesFailed, 0);
  assert.equal(result.assets.resourcesInlined, 7);
  assert.equal(result.assets.resourcesFound, 7);
  assert.ok(result.html.includes('<base href="https://example.com/">'));
});

test('flattens statically resolvable and literal dynamic module imports', async () => {
  const moduleFixtures = new Map([
    [pageUrl, {
      type: 'text/html; charset=utf-8',
      body: '<html><head><title>Module test</title><script type="importmap">{"imports":{"@site/":"./modules/"}}</script><script type="module" src="/main.js"></script></head><body></body></html>',
    }],
    ['https://example.com/main.js', {
      type: 'text/javascript; charset=utf-8',
      body: 'import { twice } from "./dep.js"; import settings from "@site/settings.json" with { type: "json" }; const load = () => import("./lazy.js"); window.result = twice(settings.value);',
    }],
    ['https://example.com/dep.js', {
      type: 'text/javascript; charset=utf-8',
      body: 'export const twice = value => value * 2;',
    }],
    ['https://example.com/modules/settings.json', {
      type: 'application/json; charset=utf-8',
      body: '{"value":21}',
    }],
    ['https://example.com/lazy.js', {
      type: 'text/javascript; charset=utf-8',
      body: 'export default 42;',
    }],
  ]);
  const result = await convertSite(pageUrl, {}, { fetch: makeMockFetch(moduleFixtures) });

  assert.ok(result.html.includes('type="module"'));
  assert.ok(result.html.includes('data:text/javascript;charset=utf-8;base64,'));
  assert.ok(result.html.includes('data:application/json;base64,'));
  assert.ok(!result.html.includes('src="/main.js"'));
  const source = moduleScriptSource(result.html);
  assertModuleParses(source);
  const [imports] = parseModuleImports(source);
  assert.equal(imports.length, 3);
  for (const entry of imports) {
    assert.match(specifierText(source, entry), /^data:/);
  }
  assert.match(source, /import\("data:text\/javascript/);
  assert.equal(result.assets.resourcesInlined, 4);
  assert.equal(result.assets.resourcesFailed, 0);
  assert.deepEqual(result.warnings, []);
});

test('escapes closing raw-text tags in downloaded scripts and styles', async () => {
  const tagFixtures = new Map([
    [pageUrl, {
      type: 'text/html',
      body: '<html><head><link rel="stylesheet" href="/unsafe.css"><script src="/unsafe.js"></script></head><body></body></html>',
    }],
    ['https://example.com/unsafe.css', { type: 'text/css', body: '.x { content: "</style><script>bad()</script>" }' }],
    ['https://example.com/unsafe.js', { type: 'text/javascript', body: 'window.literal = "</script>";' }],
  ]);
  const result = await convertSite(pageUrl, {}, { fetch: makeMockFetch(tagFixtures) });
  assert.ok(!result.html.includes('content: "</style><script>'));
  assert.ok(result.html.includes('<\\/script'));
  assert.equal((result.html.match(/<\/style>/g) || []).length, 1);
  const scriptNodes = elementsByTag(parseHtml(result.html), 'script');
  assert.equal(scriptNodes.length, 1);
  assert.ok(scriptNodes[0].childNodes[0].value.includes('<\\/script'));
});

test('preserves failed assets as remote references and reports the reason', async () => {
  const fetch = async (input) => {
    const key = input instanceof URL ? input.href : String(input);
    if (key === pageUrl) return {
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: Buffer.from('<html><head><title>Missing asset</title></head><body><img src="/missing.png"></body></html>'),
      url: pageUrl,
    };
    throw new Error('fixture not found');
  };
  const result = await convertSite(pageUrl, {}, { fetch });
  assert.match(result.html, /src="\/missing\.png"/);
  assert.equal(result.assets.resourcesFailed, 1);
  assert.equal(result.assets.entries[0].status, 'failed');
});

test('removes non-public assets instead of preserving a client-side local-network request', async () => {
  const fetch = async (input) => {
    const key = input instanceof URL ? input.href : String(input);
    if (key === pageUrl) return {
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: Buffer.from('<html><body><img src="http://127.0.0.1/admin"></body></html>'),
      url: pageUrl,
    };
    throw new FetchFailure('PRIVATE_HOST', 'The destination is not public.');
  };
  const result = await convertSite(pageUrl, {}, { fetch });
  assert.ok(!result.html.includes('127.0.0.1'));
  assert.equal(result.assets.resourcesFailed, 1);
  assert.ok(result.warnings.some((warning) => warning.includes('removed for safety')));
});

test('can return HTML without duplicating the large data URI in the API response', async () => {
  const htmlResponse = new Map([[pageUrl, {
    type: 'text/html; charset=utf-8',
    body: '<html><head><title>Compact response</title></head><body>Hello</body></html>',
  }]]);
  const result = await convertSite(pageUrl, {}, { fetch: makeMockFetch(htmlResponse), includeDataUrl: false });
  assert.equal(result.dataUrl, undefined);
  assert.equal(result.dataUriCharacters, 'data:text/html;charset=utf-8;base64,'.length + 4 * Math.ceil(result.htmlBytes / 3));
});

test('rejects URLs that do not return HTML', async () => {
  const fetch = async () => ({
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from('{"ok":true}'),
    url: pageUrl,
  });
  await assert.rejects(() => convertSite(pageUrl, {}, { fetch }), { code: 'NOT_HTML' });
});
