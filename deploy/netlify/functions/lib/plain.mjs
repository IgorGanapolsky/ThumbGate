// Turns machine-ish PR titles into plain English for a human reader in Slack.
export const clean = (text, max = 120) => {
  const line = String(text || '').split('\n')[0].replace(/[<>&|*_~`]/g, '').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const TYPES = {
  feat: 'New feature', fix: 'Fix', chore: 'Maintenance', docs: 'Docs', refactor: 'Refactor',
  test: 'Tests', ci: 'CI', perf: 'Performance', build: 'Build', style: 'Styling', revert: 'Revert',
};

// "fix(site): hero text (#12)" -> { kind: "Fix", area: "site", summary: "Hero text" }
export function plainTitle(title) {
  const text = clean(title, 140).replace(/\s*\(#\d+\)\s*$/, '');
  const m = /^(\w+)(?:\(([^)]{1,40})\))?!?:\s*(.+)$/.exec(text);
  if (!m || !TYPES[m[1].toLowerCase()]) return { kind: 'Change', area: '', summary: text.charAt(0).toUpperCase() + text.slice(1) };
  const summary = m[3].charAt(0).toUpperCase() + m[3].slice(1);
  return { kind: TYPES[m[1].toLowerCase()], area: m[2] || '', summary };
}

export const headline = (title) => {
  const t = plainTitle(title);
  return `${t.kind}${t.area ? ` (${t.area})` : ''}: ${t.summary}`;
};
