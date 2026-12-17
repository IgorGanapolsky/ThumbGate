'use strict';

const CLI_PATH = '/install#github-tarball';
const HOSTS_PATH = '/host-matrix';
const CLI_CTA = 'Get the ThumbGate CLI';
const DEMO = 'thumbgate decision-check';
const EXAMPLE = `Run ${DEMO} to compare two rows in an isolated test. Git never runs.`;
const PUSH_RESULT = 'Force push → BLOCK';
const RESULTS = 'git status → ALLOW\n' + PUSH_RESULT;
const PROOF = [EXAMPLE, RESULTS, CLI_CTA].join('\n\n');
const SHORT_DEMO = ['Run ' + DEMO + ' locally. Git never runs.', RESULTS, CLI_CTA].join('\n\n');
const HOOK = 'To enforce the rule in Claude Code, connect its PreToolUse hook.';
const MCP_LIMIT = 'MCP alone is advisory.';
const SUPPORT_CTA = 'Check your agent’s support';
const HOST_COMPARISON = ['Claude Code + ThumbGate hook → can block\n' + MCP_LIMIT, SUPPORT_CTA].join('\n\n');

function buildInstagramCaption(guideUrl = `https://thumbgate.ai${CLI_PATH}`) {
  return [
    'Would Claude Code stop before a force push on your shared branch?',
    EXAMPLE,
    RESULTS,
    HOOK,
    `${CLI_CTA}\n${guideUrl}`,
    '#AIAgents #DeveloperTools #ClaudeCode #ThumbGate',
  ].join('\n\n');
}

module.exports = {
  CLI_PATH, HOSTS_PATH, CLI_CTA, DEMO, EXAMPLE, PUSH_RESULT, RESULTS, PROOF, SHORT_DEMO,
  HOOK, MCP_LIMIT, SUPPORT_CTA, HOST_COMPARISON, buildInstagramCaption,
};
