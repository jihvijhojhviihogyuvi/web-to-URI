import test from 'node:test';
import assert from 'node:assert/strict';
import { parseScannerResponse } from '../public/api-response.js';

test('parses a successful scanner response', async () => {
  const response = new Response(JSON.stringify({ html: '<!doctype html>', title: 'Test' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  assert.deepEqual(await parseScannerResponse(response), { html: '<!doctype html>', title: 'Test' });
});

test('preserves useful JSON error responses from the scanner', async () => {
  const response = new Response(JSON.stringify({ error: 'Could not connect to that website.', code: 'FETCH_FAILED' }), {
    status: 502,
    headers: { 'Content-Type': 'application/json' },
  });
  await assert.rejects(() => parseScannerResponse(response), (error) => {
    assert.match(error.message, /Could not connect to that website/);
    assert.equal(error.code, 'FETCH_FAILED');
    assert.equal(error.status, 502);
    return true;
  });
});

test('shows status and a short excerpt when a proxy returns non-JSON', async () => {
  const response = new Response('<html><title>Bad gateway</title>Upstream is unavailable</html>', {
    status: 502,
    headers: { 'Content-Type': 'text/html' },
  });
  await assert.rejects(() => parseScannerResponse(response), (error) => {
    assert.match(error.message, /HTTP 502/);
    assert.match(error.message, /text\/html/);
    assert.match(error.message, /Upstream is unavailable/);
    assert.doesNotMatch(error.message, /Try a smaller page/);
    return true;
  });
});

test('explains how to recover from a response-size limit', async () => {
  const response = new Response('request too large', { status: 413, headers: { 'Content-Type': 'text/plain' } });
  await assert.rejects(() => parseScannerResponse(response), /smaller page or turn off some asset options/);
});

test('rejects incomplete success payloads', async () => {
  const response = new Response(JSON.stringify({ title: 'Missing HTML' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  await assert.rejects(() => parseScannerResponse(response), /response was incomplete/);
});
