const assert = require('node:assert/strict');
const dns = require('node:dns');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const { boardImageHandler } = require('../electron/board-images.cjs');

test('whiteboard images use only public DNS results and forward no renderer credentials', async (t) => {
  t.mock.method(dns, 'lookup', (_host, _options, done) => done(null, [
    { address: '10.0.0.8', family: 4 },
    { address: 'fd00::8', family: 6 },
    { address: '8.8.8.8', family: 4 },
  ]));
  t.mock.method(https, 'get', (url, options, callback) => {
    assert.deepEqual(options.headers, { Accept: 'image/*' });
    options.lookup(url.hostname, { all: true }, (error, addresses) => {
      assert.ifError(error);
      assert.deepEqual(addresses, [{ address: '8.8.8.8', family: 4 }]);
    });
    const response = Readable.from([Buffer.from('synthetic image')]);
    response.statusCode = 200;
    response.headers = { 'content-type': 'image/png' };
    queueMicrotask(() => callback(response));
    return new EventEmitter();
  });
  const handle = boardImageHandler(new AbortController().signal);
  const response = await handle(new Request('https://images.example.test/image.png', {
    headers: { Cookie: 'synthetic', Referer: 'https://example.test' },
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'image/png');
  assert.equal(await response.text(), 'synthetic image');
});

test('whiteboard stops when DNS has no public address or a reply is not an image', async (t) => {
  const lookup = t.mock.method(dns, 'lookup', (_host, _options, done) =>
    done(null, [{ address: '192.168.0.8', family: 4 }]));
  const get = t.mock.method(https, 'get', (url, options, callback) => {
    const outgoing = new EventEmitter();
    queueMicrotask(() => options.lookup(url.hostname, { all: true }, (error) => {
      if (error) {
        outgoing.emit('error', error);
        return;
      }
      const response = Readable.from(['<html>synthetic page</html>']);
      response.statusCode = 200;
      response.headers = { 'content-type': 'text/html' };
      callback(response);
    }));
    return outgoing;
  });
  const handle = boardImageHandler(new AbortController().signal);
  assert.equal((await handle(new Request('https://images.example.test/'))).status, 502);
  assert.equal(lookup.mock.callCount(), 1);
  lookup.mock.mockImplementation((_host, _options, done) =>
    done(null, [{ address: '8.8.8.8', family: 4 }]));
  assert.equal((await handle(new Request('https://images.example.test/'))).status, 502);
  assert.equal(get.mock.callCount(), 2);
});
