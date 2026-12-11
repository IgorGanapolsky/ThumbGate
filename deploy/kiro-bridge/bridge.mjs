// Kiro (AWS agent, free plan) working for ThumbGate from Slack. Outbound Socket Mode only; nothing is exposed.
// Kiro runs as the "tg" agent (see agent-prompt.md) with tools trusted, inside a clone of the ThumbGate repo.
import { SocketModeClient } from '@slack/socket-mode';
import { WebClient } from '@slack/web-api';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, existsSync } from 'node:fs';

const { SLACK_APP_TOKEN, SLACK_BOT_TOKEN } = process.env;
const GH_TOKEN_VAR = 'GITHUB_TOKEN'; // optional repo-scoped token, set as a Railway secret
const DAILY_CAP = Number(process.env.KIRO_DAILY_CAP || 40);
const TIMEOUT_MS = 8 * 60 * 1000;
const HOME = process.env.HOME || '/data';
const REPO_DIR = `${HOME}/work/ThumbGate`;
const REPO_URL = 'https://github.com/IgorGanapolsky/ThumbGate.git';
const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]/g;
const log = (...a) => console.log(new Date().toISOString(), ...a);

const loggedIn = () => spawnSync('kiro-cli', ['whoami'], { encoding: 'utf8' }).status === 0;

async function ensureLogin() {
  while (!loggedIn()) {
    log('kiro-cli not logged in; starting Google device login (see URL below)');
    spawnSync('sh', ['/app/login.sh'], { stdio: 'inherit' });
  }
  log('kiro-cli logged in:', spawnSync('kiro-cli', ['whoami'], { encoding: 'utf8' }).stdout.trim().replace(/\n/g, ' | '));
}

// Kiro runs with tools trusted, so it only gets a scrubbed environment: never the Slack tokens.
function kiroEnv() {
  const env = { PATH: process.env.PATH, HOME, LANG: 'C.UTF-8', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' };
  if (process.env[GH_TOKEN_VAR]) env[GH_TOKEN_VAR] = process.env[GH_TOKEN_VAR];
  return env;
}

function sh(cmd) {
  return spawnSync('sh', ['-c', cmd], { env: kiroEnv(), encoding: 'utf8' });
}

function setupWorkspace() {
  mkdirSync(`${HOME}/.kiro/agents`, { recursive: true });
  copyFileSync('/app/agent-prompt.md', `${HOME}/.kiro/agents/agent-prompt.md`);
  copyFileSync('/app/kiro-agent.json', `${HOME}/.kiro/agents/tg.json`);
  sh('git config --global user.name "Kiro (ThumbGate)" && git config --global user.email "kiro@thumbgate.ai"');
  if (process.env[GH_TOKEN_VAR]) {
    sh(`git config --global credential.helper '!f() { echo username=x-access-token; echo "password=$${GH_TOKEN_VAR}"; }; f'`);
    log('git push credentials configured');
  } else {
    log('no repo token set: Kiro is read-only on GitHub');
  }
  mkdirSync(`${HOME}/work`, { recursive: true });
  if (!existsSync(`${REPO_DIR}/.git`)) log('clone', sh(`git clone --depth 50 ${REPO_URL} ${REPO_DIR} 2>&1 | tail -1`).stdout.trim());
  else sh(`cd ${REPO_DIR} && git fetch -q origin main`);
}

// Each task gets its own git worktree (detached at origin/main) so two tasks never share a checkout.
let taskSeq = 0;
function askKiro(prompt) {
  return new Promise((resolve) => {
    const dir = `${HOME}/work/tasks/t${Date.now()}-${taskSeq++}`;
    sh(`cd ${REPO_DIR} && git fetch -q origin main && git worktree prune && git worktree add --detach ${dir} origin/main 2>&1 | tail -1`);
    // detached: own process group, so a timeout can kill the shell tools Kiro started too.
    const p = spawn('kiro-cli', ['chat', '--agent', 'tg', '--trust-all-tools', '--no-interactive', prompt], { cwd: dir, env: kiroEnv(), detached: true });
    let out = '';
    let done = false;
    const finish = (note) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { process.kill(-p.pid, 'SIGKILL'); } catch { /* group already gone */ }
      sh(`cd ${REPO_DIR} && git worktree remove --force ${dir}`);
      const text = out.replace(ANSI, '').split('\n')
        .filter((l) => !/running as root|warnOnElevated|Hide this warning|^\[sandbox\]|^\[tool\]/i.test(l)).join('\n').trim();
      resolve(note ? `${text}\n(${note})`.trim() : text || 'Kiro returned no text (it may have hit its free-plan limit).');
    };
    const timer = setTimeout(() => finish('stopped after the 8 minute task limit'), TIMEOUT_MS);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', () => {});
    p.on('close', () => finish(''));
    p.on('error', () => finish('could not start kiro-cli'));
  });
}

const toSlack = (t) => t.replace(/\*\*(.+?)\*\*/g, '*$1*').slice(0, 3500);

await ensureLogin();
setupWorkspace();
const web = new WebClient(SLACK_BOT_TOKEN);
const socket = new SocketModeClient({ appToken: SLACK_APP_TOKEN });
const me = (await web.auth.test()).user_id;
log('slack bot user', me);

let day = '', count = 0, busy = 0;
async function handle(event, inDm) {
  if (event.user === me) return;
  const thread = inDm ? event.thread_ts : (event.thread_ts || event.ts);
  const reply = (text) => web.chat.postMessage({ channel: event.channel, ...(thread ? { thread_ts: thread } : {}), text });
  const today = new Date().toISOString().slice(0, 10);
  if (day !== today) { day = today; count = 0; }
  if (count >= DAILY_CAP) return reply(`Kiro has hit today's cap of ${DAILY_CAP} answers on the free plan. Back tomorrow.`);
  if (busy >= 2) return reply('Kiro is busy with two other tasks. Ask again in a few minutes.');
  const q = (event.text || '').replace(new RegExp(`<@${me}>`, 'g'), '').trim();
  if (!q) return reply('Hi, I am Kiro. Give me a ThumbGate task.');
  count++; busy++;
  web.reactions.add({ channel: event.channel, timestamp: event.ts, name: 'eyes' }).catch(() => {});
  try {
    const a = await askKiro(`[Slack ${inDm ? 'DM' : `channel ${event.channel}`}, message from ${event.user || event.bot_id || 'an app'}]\n${q}`);
    await reply(toSlack(a));
    log('answered', event.channel, thread || event.ts);
  } catch (e) { log('error', e.message); await reply('Kiro hit an error on that task.'); }
  finally { busy--; }
}

socket.on('app_mention', async ({ event, ack }) => { await ack(); await handle(event, false); });
// Direct messages to the app. Channel messages also arrive (message.channels is subscribed) and are acked and ignored.
socket.on('message', async ({ event, ack }) => {
  await ack();
  if (event.channel_type !== 'im' || event.bot_id || (event.subtype && event.subtype !== 'file_share')) return;
  await handle(event, true);
});
socket.on('connected', () => log('socket connected'));
await socket.start();
setInterval(() => { if (!loggedIn()) log('WARNING kiro login expired'); }, 3600_000);
