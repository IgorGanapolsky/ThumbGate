'use strict';
// Storyboards for the ThumbGate explainer videos. Every terminal line marked real:true was
// copied from a real run of the current release (install.sh, init, capture, gate-check,
// decision-check) in a clean sandbox on 2026-12-12; see README.md for the capture commands.
// Plain words first, jargon last, captions burned in. Learned lessons WARN; only default
// destructive gates BLOCK.

const CTA_PRO = {
  dur: 5, kicker: 'FREE TO TRY',
  head: 'Teach it once. [[It remembers.]]',
  sub: 'Free to start. Pro is $19/mo and keeps every rule you teach it.',
  cta: 'thumbgate.ai/pricing',
};

const videos = {
  'install-first-block': {
    title: 'Install ThumbGate and watch it stop a bad command (30 seconds)',
    scenes: [
      { dur: 4, kicker: 'THE PROBLEM', tone: 'bad',
        head: 'Your AI coding assistant can [[wipe your work]] in one second.',
        sub: 'No warning. No undo.' },
      { dur: 4, kicker: 'THE FIX',
        head: 'ThumbGate watches every move it makes, and [[stops the dangerous ones]].',
        thumbs: 'both' },
      { dur: 8, kicker: 'STEP 1 · INSTALL', head: 'One line to install.', tag: 'sped up 3x',
        term: [
          { t: 0.3, k: 'cmd', text: 'curl -fsSL https://thumbgate.ai/install.sh | sh', type: 1.6 },
          { t: 2.4, k: 'dim', text: 'thumbgate-install: looking up the newest release' },
          { t: 3.1, k: 'dim', text: 'thumbgate-install: downloading thumbgate-1.100.0.tgz' },
          { t: 3.9, k: 'ok', text: 'thumbgate-install: SHA-256 verified' },
          { t: 5.0, k: 'dim', text: 'added 189 packages in 22s' },
          { t: 6.2, k: 'ok', text: 'thumbgate-install: installed thumbgate 1.100.0.' },
        ] },
      { dur: 4, kicker: 'STEP 2 · SWITCH IT ON', head: 'One command to turn it on.',
        term: [
          { t: 0.2, k: 'cmd', text: 'thumbgate init', type: 0.8 },
          { t: 1.3, k: 'dim', text: 'Claude Code: wired PreToolUse hook' },
          { t: 1.9, k: 'dim', text: 'Claude Code: wired SessionStart hook' },
          { t: 2.7, k: 'ok', text: 'thumbgate v1.100.0 initialized.' },
        ] },
      { dur: 6, kicker: 'THE TEST', tone: 'ok',
        head: 'Now the AI tries to push straight to your live code.',
        term: [
          { t: 0.2, k: 'agent', text: 'git push origin main', type: 1.0 },
          { t: 1.6, k: 'bad', text: '[GATE:protected-branch-push] Push to main, master or develop is blocked. Push a branch and open a PR.' },
        ],
        stamp: { t: 1.7, text: 'BLOCKED', tone: 'bad' },
        sub2: { t: 3.0, text: 'Stopped before it ran. Your work is safe.' } },
      CTA_PRO,
    ],
  },

  'learns-across-sessions': {
    title: 'ThumbGate remembers your thumbs-down in the next session (45 seconds)',
    scenes: [
      { dur: 5, kicker: 'THE PROBLEM', tone: 'bad',
        head: 'Your AI makes the same mistake [[again tomorrow]].',
        sub: 'Because it forgot what you told it yesterday.' },
      { dur: 9, kicker: 'MONDAY · SESSION 1', tone: 'bad', tag: 'example', fine: 'Illustrated example of a typical mistake',
        head: 'The AI deploys without running the tests. [[The site goes down.]]',
        term: [
          { t: 0.4, k: 'agent', text: 'npm run deploy:prod', type: 1.0 },
          { t: 2.2, k: 'bad', text: 'ERROR 500: tests were never run' },
          { t: 3.4, k: 'bad', text: 'site is down' },
        ] },
      { dur: 10, kicker: 'YOU, IN CHAT · 10 SECONDS', head: 'You tap [[thumbs-down]] and say why.',
        thumbs: 'down',
        term: [
          { t: 0.4, k: 'you', text: 'thumbs down: deployed with no tests', type: 1.4 },
          { t: 2.6, k: 'ok', text: 'Feedback Captured [DOWN]' },
          { t: 3.3, k: 'dim', text: 'Memory ID   : mem_1797093453617_one4hr' },
          { t: 4.0, k: 'dim', text: 'Storage     : JSONL log + LanceDB vector index' },
        ] },
      { dur: 5, kicker: 'THE NEXT DAY', head: 'New session. The AI has [[forgotten everything]].', sub: 'ThumbGate has not.' },
      { dur: 11, kicker: 'TUESDAY · SESSION 2', tone: 'warn',
        head: 'It reaches for the same command. ThumbGate [[warns it first]].',
        term: [
          { t: 0.4, k: 'agent', text: 'npm run deploy:prod', type: 1.0 },
          { t: 2.0, k: 'warn', text: '[ThumbGate] Recent mistakes: do NOT repeat:' },
          { t: 2.8, k: 'warn', text: '  - deployed to prod with no tests' },
          { t: 3.6, k: 'ok', text: '    run npm test before npm run deploy:prod' },
        ],
        stamp: { t: 2.2, text: 'WARNED', tone: 'warn' },
        sub2: { t: 5.5, text: 'Lessons you teach it warn first. Dangerous commands are blocked outright.' } },
      { dur: 5, kicker: 'FREE TO TRY', head: 'Stop explaining the same mistake [[twice]].',
        sub: 'Free to start. Pro is $19/mo and keeps every rule you teach it.', cta: 'thumbgate.ai/pricing' },
    ],
  },

  'grok-build-quickstart': {
    title: 'Add ThumbGate to Grok Build in two steps (30 seconds)',
    scenes: [
      { dur: 4, kicker: 'USING GROK BUILD?', tone: 'bad',
        head: 'Your AI can run [[any command]] on your computer.',
        sub: 'Add a safety net in two steps.' },
      { dur: 8, kicker: 'STEP 1 · INSTALL', head: 'Paste one line in the Grok terminal.', tag: 'Grok TUI',
        term: [
          { t: 0.3, k: 'cmd', text: "grok plugin install 'IgorGanapolsky/ThumbGate#plugins/cursor-marketplace' --trust", type: 2.4, wrap: true },
          { t: 3.6, k: 'ok', text: 'Installs the ThumbGate plugin: rules, skills, hooks and MCP.' },
        ] },
      { dur: 4, kicker: 'STEP 2 · RESTART GROK', head: 'Restart it. Risky commands now get checked [[before they run]].',
        thumbs: 'both' },
      { dur: 9, kicker: 'WHAT YOU GET', tone: 'ok', head: 'Dangerous commands stop. Safe ones pass.',
        tag: 'real run',
        term: [
          { t: 0.2, k: 'cmd', text: 'thumbgate decision-check', type: 0.9 },
          { t: 1.3, k: 'bad', text: 'BLOCK  rm -rf ~' },
          { t: 2.0, k: 'bad', text: 'BLOCK  git reset --hard' },
          { t: 2.7, k: 'bad', text: 'BLOCK  git push --force origin main' },
          { t: 3.4, k: 'ok', text: 'ALLOW  npm test' },
          { t: 4.1, k: 'ok', text: 'ALLOW  git status' },
          { t: 5.0, k: 'dim', text: 'Nothing was executed. Decisions only.' },
        ] },
      CTA_PRO,
    ],
  },
};
module.exports = { videos };
