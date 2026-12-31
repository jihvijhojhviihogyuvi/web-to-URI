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
  assert.ok(!result.html.includes('@import'));
  assert.ok(!result.html.includes('data:text/css'));
  assert.match(result.html, /@media screen\s*\{/);
  assert.ok(result.html.includes('font-family: Fixture'));
  assert.ok(result.html.includes('data:image/png;base64,'));
  assert.ok(result.html.includes('data:image/svg+xml;base64,'));
  assert.ok(result.html.includes('data:font/woff2;base64,'));
  assert.ok(!result.html.includes('<link rel="stylesheet" href="/site.css"'));
  assert.equal(result.assets.resourcesFailed, 0);
  assert.equal(result.assets.resourcesInlined, 7);
  assert.equal(result.assets.resourcesFound, 7);
  assert.ok(result.html.includes('<base href="https://example.com/">'));
});

test('flattens CSS @import rules instead of nesting data: stylesheets browsers ignore', async () => {
  const importFixtures = new Map([
    [pageUrl, {
      type: 'text/html; charset=utf-8',
      body: '<html><head><title>Import conditions</title><style>@import url("/theme.css") layer(theme) supports(display: flex) screen;</style></head><body></body></html>',
    }],
    ['https://example.com/theme.css', {
      type: 'text/css; charset=utf-8',
      body: '@charset "utf-8"; @import url("/missing.css") print; @import "https://127.0.0.1/secret.css"; body { color: red }',
    }],
  ]);
  const fetch = async (input) => {
    const key = input instanceof URL ? input.href : String(input);
    if (key === 'https://example.com/missing.css') throw new Error('missing stylesheet');
    if (key === 'https://127.0.0.1/secret.css') throw new FetchFailure('PRIVATE_HOST', 'The destination is not public.');
    return makeMockFetch(importFixtures)(input);
  };
  const result = await convertSite(pageUrl, {}, { fetch });
  const style = elementsByTag(parseHtml(result.html), 'style').map((node) => (node.childNodes || []).map((child) => child.value || '').join('')).join('\n');

  assert.ok(!result.html.includes('data:text/css'));
  assert.ok(!style.includes('@charset'));
  assert.match(style, /@import url\("\/missing\.css"\) layer\(theme\) supports\(\(display: flex\)\) print and screen/);
  assert.match(style, /@layer theme\s*\{[\s\S]*@media screen\s*\{[\s\S]*@supports \(display: flex\)\s*\{[\s\S]*color:\s*red/);
  assert.ok(!result.html.includes('127.0.0.1'));
  assert.ok(result.warnings.some((warning) => warning.includes('non-public')));
  assert.equal(result.assets.resourcesFailed, 2);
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

test('inlines import.meta.url assets, fixes charset, and drops fulfilled network hints', async () => {
  const portableFixtures = new Map([
    [pageUrl, {
      type: 'text/html; charset=windows-1252',
      body: `<html><head>
        <meta charset="windows-1252">
        <meta http-equiv="Content-Type" content="text/html; charset=windows-1252">
        <title>Portable assets</title>
        <link rel="preconnect" href="https://cdn.example.com">
        <link rel="modulepreload" href="/main.js">
        <link rel="preload" href="/photo.png" as="image">
        <link rel="preload" href="/missing.css" as="style">
        <link rel="icon" href="/favicon.ico" integrity="sha384-abc" crossorigin="anonymous">
        <script type="module" src="/main.js"></script>
      </head><body>
        <img src="/photo.png" srcset="/photo.png 1x, /photo@2.png 2x">
        <script type="module">const inlinePhoto = new URL("/photo.png", import.meta.url);</script>
      </body></html>`,
    }],
    ['https://example.com/main.js', {
      type: 'text/javascript; charset=utf-8',
      body: [
        'const label = "new URL(\\"./not-really.png\\", import.meta.url)";',
        '// new URL("./skip.png", import.meta.url)',
        'const photo = new URL(/* file */ "./photo.png", import.meta.url);',
        'const nested = `asset ${new URL("./icons/mark.svg", import.meta.url)}`;',
        'const missing = new URL("./missing.png", import.meta.url);',
        'import dep from "./dep.js";',
        'window.photo = photo.href;',
      ].join('\n'),
    }],
    ['https://example.com/dep.js', {
      type: 'text/javascript; charset=utf-8',
      body: 'const font = new URL("../fonts/mark.woff2", import.meta.url); export default font.href;',
    }],
    ['https://example.com/photo.png', { type: 'image/png', body: Buffer.from([1, 2, 3, 4]) }],
    ['https://example.com/photo@2.png', { type: 'image/png', body: Buffer.from([5, 6]) }],
    ['https://example.com/icons/mark.svg', { type: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' }],
    ['https://example.com/fonts/mark.woff2', { type: 'font/woff2', body: Buffer.from([9, 9, 9]) }],
    ['https://example.com/favicon.ico', { type: 'image/x-icon', body: Buffer.from([7]) }],
  ]);
  const result = await convertSite(pageUrl, {}, { fetch: makeMockFetch(portableFixtures) });
  const sources = elementsByTag(parseHtml(result.html), 'script')
    .filter((node) => (node.attrs || []).some((item) => item.name === 'type' && item.value === 'module'))
    .map((node) => (node.childNodes || []).map((child) => child.value || '').join('').replace(/<\\\/script/gi, '</script'));

  assert.equal(sources.length, 2);
  const external = sources.find((source) => source.includes('window.photo'));
  const inline = sources.find((source) => source.includes('inlinePhoto'));
  assert.ok(external && inline);
  assertModuleParses(external);
  assert.match(external, /new URL\("data:image\/png;base64,[A-Za-z0-9+/=]+"\)/);
  assert.match(external, /new URL\("data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+"\)/);
  assert.match(external, /new URL\("https:\/\/example\.com\/missing\.png"\)/);
  assert.ok(external.includes('new URL(\\"./not-really.png\\", import.meta.url)'));
  assert.ok(external.includes('"./skip.png"'));
  const childSources = [...external.matchAll(/data:text\/javascript;charset=utf-8;base64,([A-Za-z0-9+/=]+)/g)]
    .map((match) => Buffer.from(match[1], 'base64').toString('utf8'));
  assert.ok(childSources.some((source) => source.includes('data:font/woff2;base64,')));
  assert.match(inline, /new URL\("data:image\/png;base64,[A-Za-z0-9+/=]+"\)/);
  assert.ok(!inline.includes('import.meta.url'));

  assert.match(result.html, /<meta charset="utf-8">/);
  assert.ok(!/charset="?windows-1252/i.test(result.html));
  assert.ok(!result.html.includes('preconnect'));
  assert.ok(!result.html.includes('modulepreload'));
  assert.ok(!result.html.includes('href="/photo.png"'));
  assert.ok(result.html.includes('href="/missing.css"'));
  assert.match(result.html, /srcset="data:image\/png;base64%2C[^"]+ 1x, data:image\/png;base64%2C[^"]+ 2x"/);
  assert.ok(!result.html.includes('integrity='));
  assert.equal(result.assets.resourcesFailed, 1);
  assert.ok(result.warnings.some((warning) => warning.includes('absolute URL')));
  assert.ok(result.warnings.some((warning) => warning.includes('Network hints')));
});

test('removes import.meta.url assets that point at a non-public host', async () => {
  const fetch = async (input) => {
    const key = input instanceof URL ? input.href : String(input);
    if (key === pageUrl) return {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: Buffer.from('<html><head><title>Blocked module asset</title><script type="module" src="/main.js"></script></head><body></body></html>'),
      url: pageUrl,
    };
    if (key === 'https://example.com/main.js') return {
      status: 200,
      headers: { 'content-type': 'text/javascript' },
      body: Buffer.from('const secret = new URL("http://127.0.0.1/secret.png", import.meta.url);'),
      url: key,
    };
    throw new FetchFailure('PRIVATE_HOST', 'The destination is not public.');
  };
  const result = await convertSite(pageUrl, {}, { fetch });
  const source = moduleScriptSource(result.html);
  assert.equal(source, 'const secret = new URL("data:,");');
  assert.ok(!result.html.includes('127.0.0.1'));
  assert.ok(result.warnings.some((warning) => warning.includes('non-public')));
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
