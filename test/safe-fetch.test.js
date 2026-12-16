import test from 'node:test';
import assert from 'node:assert/strict';
import { isPublicIp, validateRemoteUrl } from '../lib/safe-fetch.js';

test('allows standard public web URLs and normalizes their path', () => {
  assert.equal(validateRemoteUrl('https://example.com').href, 'https://example.com/');
  assert.equal(validateRemoteUrl('http://example.com:80/a?b=c').href, 'http://example.com/a?b=c');
  assert.equal(validateRemoteUrl('https://example.com/path#fragment').href, 'https://example.com/path');
});

test('blocks private destinations, credentials, unusual ports, and non-web protocols', () => {
  for (const url of [
    'http://127.0.0.1/',
    'http://10.2.3.4/',
    'http://192.168.1.20/',
    'http://localhost/',
    'http://printer.local/',
    'https://example.com:8443/',
    'https://user:pass@example.com/',
    'file:///etc/passwd',
  ]) {
    assert.throws(() => validateRemoteUrl(url), { name: 'FetchFailure' }, url);
  }
});

test('recognizes non-routable IPv4 and IPv6 ranges', () => {
  for (const address of [
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.10.2',
    '172.31.255.255', '192.168.1.1', '198.51.100.42', '203.0.113.7', '224.0.0.1',
    '::', '::1', 'fc00::1', 'fe80::1', 'ff02::1', '2001:db8::1', '::ffff:192.168.0.1',
  ]) assert.equal(isPublicIp(address), false, address);

  for (const address of ['8.8.8.8', '1.1.1.1', '2001:4860:4860::8888']) {
    assert.equal(isPublicIp(address), true, address);
  }
});
