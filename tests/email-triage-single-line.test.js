'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-email-fields-'));
process.env.EMAIL_DRAFTS_DIR = path.join(scratch, 'email');
process.env.SOCIAL_DRAFTS_DIR = path.join(scratch, 'social');

// The server's own dependencies are not installed here. This stand-in for zod
// keeps the pattern each field was declared with.
const field = (rule) => new Proxy({ rule }, {
  get: (target, prop) => {
    if (prop === 'rule') return target.rule;
    if (prop === 'regex') return (pattern) => field(pattern);
    return () => field(target.rule);
  },
});
const z = new Proxy({}, { get: () => () => field(null) });
const schemas = {};
const realLoad = Module._load;
Module._load = function stubbedLoad(request, ...rest) {
  if (request === 'zod') return { z };
  if (request.startsWith('@modelcontextprotocol/sdk/')) {
    return {
      McpServer: class { tool(name, _description, schema) { schemas[name] = schema; } connect() {} },
      StdioServerTransport: class {},
    };
  }
  return realLoad.call(this, request, ...rest);
};
try {
  require('../src/mcp/email-triage-server/index');
} finally {
  Module._load = realLoad;
}

test('draft header fields accept one line only', () => {
  const fields = {
    generate_draft: ['to', 'subject', 'from', 'thread_id', 'cc', 'bcc'],
    generate_social_draft: ['platform', 'tags'],
  };
  for (const [tool, names] of Object.entries(fields)) {
    for (const name of names) {
      const { rule } = schemas[tool][name];
      assert.ok(rule, `${tool}.${name} has no rule`);
      assert.equal(rule.test('Jane <jane@example.com>, bob@example.com'), true);
      for (const bad of ['a\nb', 'a\rb', 'a\0b']) assert.equal(rule.test(bad), false, `${tool}.${name}`);
    }
  }
  assert.equal(schemas.generate_draft.body.rule, null, 'the body may span lines');
});
