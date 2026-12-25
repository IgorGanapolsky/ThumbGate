const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-http-hygiene-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmp;
process.env.THUMBGATE_API_KEY = 'test-api-key';
process.env._TEST_API_KEYS_PATH = path.join(tmp, 'api-keys.json');

const { startServer } = require('../src/api/server');

let handle;
let port = 0;

function rawRequest(reqPath, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test.before(async () => {
  handle = await startServer({ port: 0 });
  port = handle.port;
});

test.after(async () => {
  handle.server.closeIdleConnections?.();
  handle.server.closeAllConnections?.();
  await new Promise((resolve) => handle.server.close(resolve));
});

test('compresses homepage HTML with br and gzip without leaking per-visitor state to public caches', async () => {
  const plain = await rawRequest('/');
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.match(plain.headers['cache-control'] || '', /private,\s*no-cache/);
  assert.ok(plain.headers.etag && plain.headers.etag.startsWith('W/"'));

  const br = await rawRequest('/', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(br.status, 200);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.match(br.headers.vary || '', /Accept-Encoding/i);
  assert.ok(br.body.length < plain.body.length * 0.5, `expected brotli to cut homepage >50% (${br.body.length} vs ${plain.body.length})`);
  const brHtml = zlib.brotliDecompressSync(br.body).toString('utf8');
  assert.match(brHtml, /<!DOCTYPE html>/i);

  const gz = await rawRequest('/', { 'Accept-Encoding': 'gzip' });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers['content-encoding'], 'gzip');
  const gzHtml = zlib.gunzipSync(gz.body).toString('utf8');
  assert.match(gzHtml, /<!DOCTYPE html>/i);
});

test('public discovery files expose CORS *, Cache-Control, ETag, 304 Not Modified, and brotli compression', async () => {
  for (const p of ['/llms.txt', '/sitemap.xml', '/openapi.json', '/.well-known/mcp/server-card.json']) {
    const res = await rawRequest(p, { 'Accept-Encoding': 'br' });
    assert.equal(res.status, 200, `${p} should return 200`);
    assert.equal(res.headers['access-control-allow-origin'], '*', `${p} missing ACAO *`);
    assert.match(res.headers['cache-control'] || '', /public,\s*max-age=\d+/, `${p} missing public Cache-Control`);
    const etag = res.headers.etag;
    assert.ok(etag && etag.startsWith('W/"'), `${p} missing weak ETag`);
    assert.equal(res.headers['content-encoding'], 'br', `${p} should compress with br`);
    assert.ok(zlib.brotliDecompressSync(res.body).length > 100, `${p} br payload should decompress`);

    const notMod = await rawRequest(p, { 'If-None-Match': etag, 'Accept-Encoding': 'br' });
    assert.equal(notMod.status, 304, `${p} should return 304 on matching If-None-Match`);
    assert.equal(notMod.body.length, 0);
    assert.equal(notMod.headers.etag, etag);
  }
});

test('private no-store routes never emit public Cache-Control or ETag', async () => {
  const res = await rawRequest('/v1/team/status');
  assert.equal(res.status, 401);
  assert.match(res.headers['cache-control'] || '', /no-store/);
  assert.equal(res.headers.etag, undefined);
});

test('fractional q-values compress, identity/304 advertise Vary: Accept-Encoding, and existing Vary: Accept is preserved', async () => {
  const qGz = await rawRequest('/llms.txt', { 'Accept-Encoding': 'gzip;q=0.5' });
  assert.equal(qGz.status, 200);
  assert.equal(qGz.headers['content-encoding'], 'gzip');

  const qZero = await rawRequest('/llms.txt', { 'Accept-Encoding': 'br;q=0, gzip;q=0.0' });
  assert.equal(qZero.status, 200);
  assert.equal(qZero.headers['content-encoding'], undefined);
  assert.match(qZero.headers.vary || '', /Accept-Encoding/i);

  const notMod = await rawRequest('/llms.txt', { 'If-None-Match': qZero.headers.etag });
  assert.equal(notMod.status, 304);
  assert.match(notMod.headers.vary || '', /Accept-Encoding/i);

  const howItWorks = await rawRequest('/how-it-works', { 'Accept-Encoding': 'br' });
  assert.equal(howItWorks.status, 200);
  assert.equal(howItWorks.headers['content-encoding'], 'br');
  assert.match(howItWorks.headers.vary || '', /\bAccept\b/i);
  assert.match(howItWorks.headers.vary || '', /\bAccept-Encoding\b/i);

  const lesson = await rawRequest('/lessons', { Authorization: 'Bearer test-api-key' });
  assert.doesNotMatch(lesson.headers['cache-control'] || '', /\bpublic\b/i);

  const cloud = await rawRequest('/cloud');
  assert.match(cloud.headers['cache-control'] || '', /private,\s*no-store/);
  assert.equal(cloud.headers.etag, undefined);

  const authTerms = await rawRequest('/terms', { Cookie: 'thumbgate_auth_session=opaque-token' });
  assert.match(authTerms.headers['cache-control'] || '', /private,\s*no-store/);

  const publicTerms = await rawRequest('/terms', { 'Accept-Encoding': 'br' });
  assert.equal(publicTerms.status, 200);
  assert.match(publicTerms.headers.vary || '', /\bDNT\b/i);
  assert.match(publicTerms.headers.vary || '', /\bSec-GPC\b/i);
  assert.match(publicTerms.headers.vary || '', /\bAccept-Encoding\b/i);
});
