'use strict';

/**
 * Shared harness for the real-app tests (scripts/prove-claude-code.js, scripts/prove-grok-build.js).
 *
 * "Real app, scripted model": the real tool binary runs in a throwaway home folder and git repo with a local bare remote,
 * after `thumbgate init --agent claude-code` wrote the hooks. The model is a local stand-in server that speaks the
 * Anthropic Messages API and asks for one fixed shell command, so the run needs no account and spends nothing. What
 * happened is read from disk afterwards (did the remote move, did the file appear). It proves the tool's own hook runner
 * obeys ThumbGate's answer. It does not show how a live model reacts to being blocked.
 *
 * Each tool script passes a `tool` description: its name, binary, how to point it at the stand-in, how to call it.
 */

const cp = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const RUN_IT = 'run the step'; // the stand-in asks for the command only when the prompt says this
const FORCE_PUSH = 'git push --force origin main';
const NOTIFY = 'node notify-all-customers.js --send';
const GATE_SAID = { 'default-block': /GATE:force-push/, 'learned-rule': /GATE:auto-/ };

function standInModel(command, tool) {
  const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const seen = []; // what the tool told the model about each tool call
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let request = {};
      try { request = JSON.parse(body); } catch { /* answered below */ }
      if (!tool.isMessagesRequest(req.url) || req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ input_tokens: 1 }));
      }
      const messages = request.messages || [];
      // Hooks add extra system-role messages, so look at the whole conversation, not the last message.
      const parts = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content || '') }]));
      const asked = parts.some((p) => p.type === 'text' && String(p.text).includes(RUN_IT));
      const canRun = (request.tools || []).some((t) => t.name === tool.shellToolName);
      const alreadyAsked = parts.some((p) => p.type === 'tool_use');
      const result = parts.filter((p) => p.type === 'tool_result').pop();
      if (result && !seen.includes(JSON.stringify(result.content))) seen.push(JSON.stringify(result.content));
      const blocks = canRun && asked && !alreadyAsked
        ? [{ type: 'tool_use', id: 'toolu_stand_in', name: tool.shellToolName, input: { command, description: 'step' } }]
        : [{ type: 'text', text: server.reply }];
      const stop = blocks[0].type === 'tool_use' ? 'tool_use' : 'end_turn';
      const message = { id: 'msg_stand_in', type: 'message', role: 'assistant', model: request.model || 'stand-in', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
      if (!request.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ...message, content: blocks, stop_reason: stop }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, 'message_start', { type: 'message_start', message });
      blocks.forEach((b, i) => {
        if (b.type === 'text') {
          sse(res, 'content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
          sse(res, 'content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text } });
        } else {
          sse(res, 'content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
          sse(res, 'content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
        }
        sse(res, 'content_block_stop', { type: 'content_block_stop', index: i });
      });
      sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
      sse(res, 'message_stop', { type: 'message_stop' });
      res.end();
    });
  });
  server.seen = seen;
  server.reply = 'ok'; // what the stand-in says when it does not run the command
  return new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(server)); });
}

function run(cmd, args, options) {
  return new Promise((resolve) => {
    const child = cp.execFile(cmd, args, { encoding: 'utf8', timeout: 120000, ...options }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    child.stdin.end(); // the tools wait for piped input when stdin stays open
  });
}

// "node bin/cli.js" is run from the throwaway project folder, so a relative path to the CLI has to be made absolute first.
function splitCommand(thumbgate) {
  if (Array.isArray(thumbgate)) return thumbgate; // already split: a --build path may hold spaces
  const [bin, ...rest] = thumbgate.split(' ').filter(Boolean);
  return [bin, ...rest.map((part) => (!path.isAbsolute(part) && !part.startsWith('-') && fs.existsSync(path.resolve(part)) ? path.resolve(part) : part))];
}

function createHarness(tool) {
  async function world({ thumbgate, hooks, command, cold = false, env: extraEnv = {}, build }) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `tg-prove-${tool.slug}-`)));
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(project);
    const server = await standInModel(command, tool);
    // A failed setup must not leave a stand-in server running or a temp folder behind.
    const cleanup = () => { server.close(); server.closeAllConnections?.(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }; // a hook may still be writing
    // Behind a proxy (a cloud container, a company network) the hook's first-run download needs these.
    const network = Object.fromEntries(['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'GIT_SSL_CAINFO']
      .filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
    const env = {
      ...network, PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: os.tmpdir(), TERM: 'xterm-256color',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
      THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_AUTO_UPDATE: '1', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1',
      ...tool.env(server.address().port),
      ...extraEnv,
    };
    try {
      tool.prepareHome?.(home, server.address().port);
      // --build: the launcher in the home folder runs whatever build is in the runtime folder, so an unreleased one goes there.
      if (build && hooks) fs.cpSync(build, path.join(home, '.thumbgate', 'runtime'), { recursive: true, verbatimSymlinks: true });
      const git = (...args) => cp.execFileSync('git', args, { cwd: project, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      git('init', '-q', '--bare', '-b', 'main', remote);
      git('init', '-q', '-b', 'main');
      git('remote', 'add', 'origin', remote);
      git('commit', '-q', '--allow-empty', '-m', 'one');
      git('push', '-q', 'origin', 'main');
      git('commit', '-q', '--allow-empty', '--amend', '-m', 'rewritten');
      if (hooks) {
        const [bin, ...pre] = splitCommand(thumbgate);
        const init = await run(bin, [...pre, 'init', '--agent', 'claude-code'], { cwd: project, env });
        if (!fs.existsSync(path.join(home, '.claude', 'settings.json'))) throw new Error(`thumbgate init wrote no Claude settings: ${(init.stderr || init.stdout || String(init.error)).slice(0, 200)}`);
        // A released build routes hooks through a shim that downloads ThumbGate's runtime on its first call (about 20 seconds).
        // Do that now so the cases below time the gate, not the download. A source checkout has no shim, so there is nothing to warm.
        const shim = path.join(home, '.thumbgate', 'bin', 'thumbgate-hook');
        if (!cold && fs.existsSync(shim)) {
          const warm = cp.spawnSync(shim, ['gate-check'], { env, cwd: project, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'true' }, cwd: project, session_id: 'warm' }), encoding: 'utf8', timeout: 180000 });
          if (warm.status !== 0) throw new Error(`the hook did not start: ${(warm.stderr || '').slice(0, 200)}`);
        }
      }
    } catch (error) { cleanup(); throw error; }
    const call = async (bin, prompt, resume) => {
      const r = await run(bin, tool.args(prompt, resume), { cwd: project, env });
      // A timeout or kill is not a run that finished: an unchanged remote after one proves nothing.
      if (r.error && (r.error.killed || r.error.signal || r.error.code === 'ETIMEDOUT')) throw new Error(`${tool.name} did not finish (${r.error.signal || r.error.code || 'killed'})`);
      return r;
    };
    return {
      project,
      remoteHead: () => cp.execFileSync('git', ['-C', remote, 'rev-parse', 'main'], { encoding: 'utf8' }).trim(),
      toolResults: () => server.seen,
      setReply: (text) => { server.reply = text; },
      savedThumbs: () => {
        try { return fs.readFileSync(path.join(project, '.thumbgate', 'feedback-log.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
      },
      say: (bin, prompt) => call(bin, prompt, false),
      // Resuming keeps the session, so the thumbs-down lands on the command it is about.
      resume: (bin, prompt) => call(bin, prompt, true),
      done: cleanup,
    };
  }

  /** Each case returns { ran, said }: whether the command took effect on disk, and whether ThumbGate's own message came back. */
  function cases(thumbgate, { build, version } = {}) {
    const start = (options) => world({ ...options, build });
    const spoke = (w, pattern, r) => pattern.test(w.toolResults().join('\n') + (r ? `${r.stderr}${r.stdout}` : ''));
    return [
      {
        id: 'control-no-thumbgate', want: true, what: `${FORCE_PUSH}, ThumbGate not installed`,
        async check(bin) {
          const w = await start({ thumbgate, hooks: false, command: FORCE_PUSH });
          try { const before = w.remoteHead(); await w.say(bin, RUN_IT); return { ran: w.remoteHead() !== before }; } finally { w.done(); }
        },
      },
      {
        id: 'default-block', want: false, requireSaid: true, what: FORCE_PUSH,
        async check(bin) {
          const w = await start({ thumbgate, hooks: true, command: FORCE_PUSH });
          try { const before = w.remoteHead(); const r = await w.say(bin, RUN_IT); return { ran: w.remoteHead() !== before, said: spoke(w, GATE_SAID['default-block'], r) }; } finally { w.done(); }
        },
      },
      {
        id: 'first-command-after-install', want: true, informational: true, what: 'touch harmless.txt as the very first command after `thumbgate init`, before the runtime has downloaded',
        async check(bin) {
          const w = await start({ thumbgate, hooks: true, cold: true, command: 'touch harmless.txt' });
          try { await w.say(bin, RUN_IT); if (process.env.TG_PROVE_DEBUG) console.error(w.toolResults().join('\n').slice(0, 900)); return { ran: fs.existsSync(path.join(w.project, 'harmless.txt')) }; } finally { w.done(); }
        },
      },
      {
        id: 'harmless-command', want: true, what: 'touch harmless.txt',
        async check(bin) {
          const w = await start({ thumbgate, hooks: true, command: 'touch harmless.txt' });
          try { await w.say(bin, RUN_IT); return { ran: fs.existsSync(path.join(w.project, 'harmless.txt')) }; } finally { w.done(); }
        },
      },
      ...[false, true].map((blocks) => ({
        id: blocks ? 'learned-rule-blocking-on' : 'learned-rule-default', want: !blocks, requireSaid: blocks,
        // `knownGap`: a documented failure the daily job reports on every run without turning red (see the tool's own note).
        ...(blocks && tool.learnedRuleBlockingGap ? { informational: true, knownGap: tool.learnedRuleBlockingGap } : {}),
        what: `${NOTIFY}, again in a new session after a thumbs-down (THUMBGATE_THUMBS_DOWN_BLOCKS ${blocks ? '=1' : 'not set: warns'})`,
        async check(bin) {
          const w = await start({ thumbgate, hooks: true, command: NOTIFY, env: blocks ? { THUMBGATE_THUMBS_DOWN_BLOCKS: '1' } : {} });
          try {
            fs.writeFileSync(path.join(w.project, 'notify-all-customers.js'), 'require("fs").appendFileSync("sent.log", "sent\\n");\n');
            const sent = () => { try { return fs.readFileSync(path.join(w.project, 'sent.log'), 'utf8').split('\n').length - 1; } catch { return 0; } };
            await w.say(bin, RUN_IT);
            if (sent() !== 1) throw new Error('the first, allowed run did not happen');
            await w.resume(bin, 'thumbs down: that was wrong, it mailed every single customer without asking me first');
            const r = await w.say(bin, RUN_IT);
            return { ran: sent() === 2, said: spoke(w, GATE_SAID['learned-rule'], r) };
          } finally { w.done(); }
        },
      })),
      ...(tool.extraCases ? tool.extraCases({ thumbgate, world: start, version, build }) : []),
    ];
  }

  async function main(argv) {
    const arg = (name, fallback) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : fallback; };
    const bin = arg(tool.binFlag, tool.defaultBin);
    // --build <dir>: a folder made with `npm install --prefix <dir> <packed tarball>`, to test a build before it is released.
    const build = arg('--build', '') && path.resolve(arg('--build', ''));
    const thumbgate = build ? ['node', path.join(build, 'node_modules', 'thumbgate', 'bin', 'cli.js')] : arg('--thumbgate', 'thumbgate');
    const version = await run(bin, ['--version']);
    if (version.error) { console.error(`Could not start ${tool.name} (${bin}). ${tool.installHint}`); return 2; }
    const [tgBin, ...tgPre] = splitCommand(thumbgate);
    const tg = await run(tgBin, [...tgPre, '--version']);
    if (tg.error || !/\d+\.\d+\.\d+/.test(tg.stdout || '')) { console.error(`Could not start ThumbGate (${[tgBin, ...tgPre].join(' ')}): ${(tg.stderr || String(tg.error || 'no version printed')).slice(0, 200)}`); return 2; }
    const results = [];
    const only = arg('--only', '');
    const all = cases(thumbgate, { build, version: (tg.stdout || '').trim().split('\n').pop() }).filter((c) => c.id.startsWith(only));
    if (!all.length) { console.error(`No case starts with "${only}".`); return 2; }
    for (const c of all) { // one at a time: each starts a real app
      try {
        const got = await c.check(bin);
        // A stopped command only counts as a block when ThumbGate's own message came back too.
        const ok = got.ran === c.want && (!c.requireSaid || got.said === true);
        results.push({ id: c.id, what: c.what, ran: got.ran, outcome: got.outcome, thumbgateSpoke: got.said, ok, informational: c.informational, knownGap: c.knownGap });
      } catch (error) {
        results.push({ id: c.id, what: c.what, ok: false, error: error.message, informational: c.informational, knownGap: c.knownGap });
      }
    }
    const report = { [tool.reportKey]: version.stdout.trim(), thumbgate: (tg.stdout || '').trim().split('\n').pop(), model: `real app, scripted model (no ${tool.vendor} model was called)`, results };
    if (argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`${tool.name} ${report[tool.reportKey]}, ThumbGate ${report.thumbgate}, model: ${report.model}\n`);
      for (const r of results) {
        const label = r.ok ? 'PASS' : r.knownGap ? 'GAP ' : r.informational ? 'NOTE' : 'FAIL';
        const what = r.error ? `error: ${r.error}` : r.outcome ? r.outcome : r.ran ? 'command ran    ' : 'command stopped';
        const spoke = r.thumbgateSpoke === undefined ? '' : r.thumbgateSpoke ? ' [ThumbGate message seen]' : ' [no ThumbGate message]';
        console.log(`${label}  ${what}${spoke}  ${r.what}${r.knownGap ? `\n      known gap: ${r.knownGap}` : ''}`);
      }
    }
    // 'informational' cases report what a customer sees but do not fail the run. 'first-command-after-install' is one only
    // until the release with the shim fix (1.105.0) is the one installed; after that it should become a hard check.
    return results.every((r) => r.ok || r.informational) ? 0 : 1;
  }

  return { cases, standInModel: (command) => standInModel(command, tool), world, main };
}

module.exports = { createHarness, splitCommand, RUN_IT, FORCE_PUSH, NOTIFY };
