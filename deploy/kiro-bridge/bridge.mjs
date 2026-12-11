// Kiro (AWS agent, free plan) answering @mentions in Slack. Outbound Socket Mode only; nothing is exposed.
import { SocketModeClient } from '@slack/socket-mode';
import { WebClient } from '@slack/web-api';
import { spawn, spawnSync } from 'node:child_process';

const { SLACK_APP_TOKEN, SLACK_BOT_TOKEN } = process.env;
const DAILY_CAP = Number(process.env.KIRO_DAILY_CAP || 40);
const TIMEOUT_MS = 4 * 60 * 1000;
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

function askKiro(prompt) {
  return new Promise((resolve) => {
    const p = spawn('kiro-cli', ['chat', '--no-interactive', prompt], { env: { ...process.env, NO_COLOR: '1' } });
    let out = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), TIMEOUT_MS);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', () => {});
    p.on('close', () => {
      clearTimeout(timer);
      const text = out.replace(ANSI, '').split('\n')
        .filter((l) => !/running as root|warnOnElevated|Hide this warning/i.test(l)).join('\n').trim();
      resolve(text || 'Kiro returned no text (it may have hit its free-plan limit).');
    });
  });
}

const toSlack = (t) => t.replace(/\*\*(.+?)\*\*/g, '*$1*').slice(0, 3500);

await ensureLogin();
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
  if (busy >= 2) return reply('Kiro is busy with two other questions. Ask again in a minute.');
  const q = (event.text || '').replace(new RegExp(`<@${me}>`, 'g'), '').trim();
  if (!q) return reply('Hi, I am Kiro. Ask me a coding question.');
  count++; busy++;
  try {
    const a = await askKiro(`You are Kiro, answering in Slack for the ThumbGate team (a pre-action firewall for AI coding agents). Be concise and plain.\n\n${q}`);
    await reply(toSlack(a));
    log('answered', event.channel, thread || event.ts);
  } catch (e) { log('error', e.message); await reply('Kiro hit an error answering that.'); }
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
