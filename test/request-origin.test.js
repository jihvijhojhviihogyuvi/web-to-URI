import test from 'node:test';
import assert from 'node:assert/strict';
import { isSameOriginRequest } from '../lib/request-origin.js';

function request({ origin, host, forwarded }) {
  return { headers: { origin, host, 'x-forwarded-host': forwarded } };
}

test('allows missing Origin and same-host browser requests', () => {
  assert.equal(isSameOriginRequest(request({ host: 'scanner.example' })), true);
  assert.equal(isSameOriginRequest(request({ origin: 'https://scanner.example', host: 'scanner.example' })), true);
  assert.equal(isSameOriginRequest(request({ origin: 'https://scanner.example:443', host: 'scanner.example' })), true);
});

test('rejects cross-origin requests even when X-Forwarded-Host is spoofed', () => {
  const spoofed = request({
    origin: 'https://evil.example',
    host: 'scanner.example',
    forwarded: 'evil.example',
  });
  assert.equal(isSameOriginRequest(spoofed), false);
  assert.equal(isSameOriginRequest(request({ origin: 'https://evil.example', host: 'scanner.example' })), false);
  assert.equal(isSameOriginRequest(request({ origin: 'not a url', host: 'scanner.example' })), false);
});

test('trusts only the last forwarded host, and only from a local proxy hop', () => {
  assert.equal(isSameOriginRequest(request({
    origin: 'https://scanner.example',
    host: '127.0.0.1:3000',
    forwarded: 'evil.example, scanner.example',
  })), true);
  assert.equal(isSameOriginRequest(request({
    origin: 'https://evil.example',
    host: 'localhost:3000',
    forwarded: 'evil.example, scanner.example',
  })), false);
  assert.equal(isSameOriginRequest(request({
    origin: 'https://scanner.example',
    host: 'app',
    forwarded: 'scanner.example',
  })), true);
});
