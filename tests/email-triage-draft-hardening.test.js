'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-email-draft-hardening-'));
process.env.EMAIL_DRAFTS_DIR = path.join(scratch, 'email');
process.env.SOCIAL_DRAFTS_DIR = path.join(scratch, 'social');

const realLoad = Module._load;
const inert = new Proxy(function inertTarget() {}, {
  get: (_target, prop) => (prop === 'then' ? undefined : inert),
  apply: () => inert,
  construct: () => inert,
});
Module._load = function stubDeps(request, ...rest) {
  if (request === 'zod') return { z: inert };
  if (request.startsWith('@modelcontextprotocol/sdk/')) {
    return { McpServer: class { tool() {} connect() {} }, StdioServerTransport: class {} };
  }
  return realLoad.call(this, request, ...rest);
};

const {
  sanitizeFilename,
  sanitizeHeaderValue,
  sanitizeBodyContent,
  safeWriteDraftFile,
  stageEmailDraft,
  stageSocialDraft,
} = require('../src/mcp/email-triage-server/index.js');

Module._load = realLoad;

test.after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

test('stageEmailDraft strips CRLF header injection across .md and .eml files (#7190/#7191)', () => {
  const dir = path.join(scratch, 'email-crlf');
  const res = stageEmailDraft(
    {
      to: 'victim@example.com\r\nBcc: attacker@evil.test',
      from: 'sender@example.com\nX-Injected: yes',
      subject: 'Hello\r\nCc: evil@evil.test',
      cc: 'a@example.com\nBcc: hidden@evil.test',
      bcc: 'b@example.com\r\nSubject: Fake',
      thread_id: 'thr_1\nStatus: SENT',
      body: 'Body line 1\0\r\nBody line 2',
    },
    { draftsDir: dir, now: 'Dec 29, 3:00 PM', draftId: 'draft_test_001' },
  );

  const md = fs.readFileSync(res.filepath, 'utf8');
  const eml = fs.readFileSync(res.emlPath, 'utf8');

  assert.equal(md.includes('\nBcc: attacker@evil.test'), false);
  assert.equal(md.includes('\nStatus: SENT'), false);
  assert.equal(eml.includes('\nBcc: attacker@evil.test'), false);
  assert.equal(eml.includes('\nX-Injected: yes'), false);
  assert.equal(eml.includes('\nCc: evil@evil.test'), false);
  assert.equal(md.includes('\0'), false);
  assert.match(eml, /Body line 1\nBody line 2/);
  assert.equal(fs.statSync(res.filepath).mode & 0o777, 0o600);
});

test('stageSocialDraft strips header newlines and enforces containment (#7192/#7193)', () => {
  const dir = path.join(scratch, 'social-crlf');
  const res = stageSocialDraft(
    {
      platform: '../twitter\r\nStatus: PUBLISHED',
      tags: '#ai\nInjected: true',
      content: 'Launch post\0 body',
      thread: '[{"text":"reply"}]',
    },
    { draftsDir: dir, now: 'Dec 29, 3:00 PM', draftId: 'draft_social_001' },
  );

  const md = fs.readFileSync(res.filepath, 'utf8');
  assert.equal(path.dirname(res.filepath), fs.realpathSync(dir));
  assert.equal(md.includes('\nStatus: PUBLISHED'), false);
  assert.equal(md.includes('\nInjected: true'), false);
  assert.equal(md.includes('\0'), false);
});

test('safeWriteDraftFile blocks path traversal, bad extensions, symlinks, and overwrites', () => {
  const dir = path.join(scratch, 'safe-write');
  fs.mkdirSync(dir, { recursive: true });

  assert.throws(() => safeWriteDraftFile(dir, '../escape.md', 'x'), /Invalid draft filename/);
  assert.throws(() => safeWriteDraftFile(dir, 'sub/escape.md', 'x'), /Invalid draft filename/);
  assert.throws(() => safeWriteDraftFile(dir, 'payload.sh', '#!/bin/sh'), /Invalid draft filename/);

  const first = safeWriteDraftFile(dir, 'draft_1.md', 'first');
  assert.equal(fs.readFileSync(first, 'utf8'), 'first');
  assert.throws(() => safeWriteDraftFile(dir, 'draft_1.md', 'overwrite'), { code: 'EEXIST' });

  const outside = path.join(scratch, 'outside.txt');
  fs.writeFileSync(outside, 'keep');
  fs.symlinkSync(outside, path.join(dir, 'draft_link.md'));
  assert.throws(() => safeWriteDraftFile(dir, 'draft_link.md', 'clobber'), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
});

test('sanitizeHeaderValue and sanitizeBodyContent enforce control-char and size bounds', () => {
  assert.equal(sanitizeHeaderValue('a\r\nb\x00\x1fc'), 'a bc');
  assert.throws(() => sanitizeBodyContent('x'.repeat(256 * 1024 + 1)), /byte limit/);
});

test('sanitizeFilename trims underscores in linear time without regex backtracking (CodeQL #734)', () => {
  assert.equal(sanitizeFilename('___hello_world___'), 'hello_world');
  assert.equal(sanitizeFilename('______'), 'draft');
  assert.equal(sanitizeFilename(`${'_'.repeat(50000)}x${'_'.repeat(50000)}`), 'x');
});
