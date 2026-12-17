'use strict';

const CLI_PATH = '/install#github-tarball';
const HOSTS_PATH = '/host-matrix';
const CLI_CTA = 'Get the ThumbGate CLI';
const DEMO = 'thumbgate decision-check';
const EXAMPLE = `Run ${DEMO} to compare two rows in an isolated test. Git never runs.`;
const RESULTS = 'git status → ALLOW\nForce push → BLOCK';
const HOSTS = 'Claude Code + ThumbGate hook → can block\nMCP alone → advisory';
const SUPPORT_CTA = 'Check your agent’s support';

function buildInstagramCaption(guideUrl = `https://thumbgate.ai${CLI_PATH}`) {
  return [
    'Would Claude Code stop before a force push on your shared branch?',
    EXAMPLE,
    RESULTS,
    'To enforce the rule in Claude Code, connect its PreToolUse hook.',
    `${CLI_CTA}\n${guideUrl}`,
    '#AIAgents #DeveloperTools #ClaudeCode #ThumbGate',
  ].join('\n\n');
}

module.exports = { CLI_PATH, HOSTS_PATH, CLI_CTA, DEMO, EXAMPLE, RESULTS, HOSTS, SUPPORT_CTA, buildInstagramCaption };
