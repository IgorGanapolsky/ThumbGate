'use strict';

// Agent-readable pages: serve a Markdown copy of public marketing pages, either at <page>.md or when the request's
// Accept header prefers text/markdown over text/html. Idea from Glintbase's agent-readiness checks (glintbase.dev),
// which look at what an agent actually receives: Markdown versions, status codes and page weight.

const fs = require('node:fs');
const path = require('node:path');

const PUBLIC_DIR = path.resolve(__dirname, '../../public');
const ORIGIN = 'https://thumbgate.ai';

// Only these marketing pages get a Markdown twin. Dashboards, admin, onboarding and intake forms never do.
const TOP_LEVEL_PAGES = new Set([
  'how-it-works', 'pricing', 'install', 'about', 'architecture', 'compare', 'guide', 'learn',
  'enterprise-governance', 'case-studies', 'host-matrix', 'evaluations', 'eval-scorecard', 'codex-plugin',
  'chatgpt-app', 'federal', 'operator-framework', 'entire',
]);
const NESTED_DIRS = new Set(['learn', 'guides', 'compare', 'blog']);

function resolveMarkdownPageFile(pathname) {
  const raw = String(pathname || '');
  const withoutMd = raw.replace(/\.md$/, '');
  const clean = withoutMd.replace(/^\/+|\/+$/g, '');
  if (clean === '' || clean === 'index') return { slug: '', file: path.join(PUBLIC_DIR, 'index.html') };
  if (!/^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*$/.test(clean)) return null;
  const parts = clean.split('/');
  if (parts.length === 1 && !TOP_LEVEL_PAGES.has(parts[0])) return null;
  if (parts.length > 1 && (parts.length > 2 || !NESTED_DIRS.has(parts[0]))) return null;
  const file = path.join(PUBLIC_DIR, `${clean}.html`);
  if (!fs.existsSync(file)) return null;
  return { slug: clean, file };
}

// True when Accept lists text/markdown with a quality at least as high as text/html (and above zero).
function prefersMarkdown(acceptHeader) {
  const accept = String(acceptHeader || '');
  if (!accept.toLowerCase().includes('markdown')) return false;
  let md = 0;
  let html = 0;
  for (const part of accept.split(',')) {
    const [type, ...params] = part.trim().toLowerCase().split(';');
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const quality = q ? Number.parseFloat(q.slice(2)) : 1;
    const value = Number.isFinite(quality) ? quality : 1;
    if (type === 'text/markdown') md = Math.max(md, value);
    if (type === 'text/html' || type === 'application/xhtml+xml') html = Math.max(html, value);
  }
  return md > 0 && md >= html;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '-', ndash: '-', hellip: '...', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', middot: '·', rarr: '->', check: 'ok' };

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : match;
    }
    return Object.hasOwn(ENTITIES, name.toLowerCase()) ? ENTITIES[name.toLowerCase()] : match;
  });
}

// Repeat a removal until nothing changes, so nested input such as `<scr<script></script>ipt>` cannot rebuild a tag
// from the pieces left behind (CodeQL js/incomplete-multi-character-sanitization).
function sweep(text, pattern) {
  let previous;
  let current = text;
  do {
    previous = current;
    current = current.replace(pattern, '');
  } while (current !== previous);
  return current;
}

function stripTags(html) {
  return decodeEntities(sweep(html, /<[^>]*>/g));
}

function stripRaw(html) {
  return sweep(html, /<[^>]*>/g);
}

// Entities stay encoded until the very end, so `&lt;gate-id&gt;` in prose or code is never mistaken for a tag.
function inline(html) {
  return html
    .replace(/<a\b[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, inner) => {
      const label = stripRaw(inline(inner)).replace(/\s+/g, ' ').trim();
      if (!label) return '';
      if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return label;
      const abs = href.startsWith('/') ? `${ORIGIN}${href}` : href;
      return `[${label}](${abs})`;
    })
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (m, t, inner) => `**${stripRaw(inner).trim()}**`)
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (m, t, inner) => `*${stripRaw(inner).trim()}*`)
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (m, inner) => `\`${stripRaw(inner).replace(/`/g, "'")}\``)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<img\b[^>]*?alt="([^"]+)"[^>]*>/gi, '$1');
}

function htmlToMarkdown(html, { canonical } = {}) {
  const title = decodeEntities((html.match(/<title>([\s\S]*?)<\/title>/i) || [, ''])[1]).trim();
  const description = decodeEntities((html.match(/<meta\s+name="description"\s+content="([^"]*)"/i) || [, ''])[1]).trim();
  let body = (html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i) || [, html])[1];
  body = sweep(body, /<!--[\s\S]*?-->/g);
  body = sweep(body, /<(script|style|svg|noscript|template|iframe|form|button|select|textarea)\b[\s\S]*?<\/\1>/gi);
  body = sweep(body, /<(nav|footer|header)\b[\s\S]*?<\/\1>/gi);
  const blocks = [];
  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (m, inner) => {
    blocks.push(`\`\`\`\n${stripTags(inner).replace(/\n+$/, '')}\n\`\`\``);
    return `\n\n@@PRE${blocks.length - 1}@@\n\n`;
  });
  body = body.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (m, level, inner) => {
    const text = stripRaw(inline(inner)).replace(/\s+/g, ' ').trim();
    return text ? `\n\n${'#'.repeat(Number(level))} ${text}\n\n` : '';
  });
  body = body.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (m, inner) => {
    const text = stripRaw(inline(inner)).replace(/\s+/g, ' ').trim();
    return text ? `\n- ${text}` : '';
  });
  body = body.replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (m, inner) => {
    const cells = [...inner.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)]
      .map((c) => stripRaw(inline(c[1])).replace(/\s+/g, ' ').trim().replace(/\|/g, '/'));
    return cells.length ? `\n| ${cells.join(' | ')} |` : '';
  });
  body = body.replace(/<\/(p|div|section|article|main|figure|figcaption|ul|ol|table|details|summary|blockquote)>/gi, '\n\n');
  body = decodeEntities(sweep(inline(body), /<[^>]*>/g));
  let text = body.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  text = text.replace(/@@PRE(\d+)@@/g, (m, i) => blocks[Number(i)]);
  // Table rows come out as bare lines; give each run a Markdown header separator after its first row.
  text = text.replace(/((?:^\| .* \|\n?)+)/gm, (run) => {
    const rows = run.trim().split('\n');
    const cols = rows[0].split('|').length - 2;
    return `${[rows[0], `|${' --- |'.repeat(Math.max(cols, 1))}`, ...rows.slice(1)].join('\n')}\n`;
  });
  const head = [];
  if (!/^#\s/.test(text) && title) head.push(`# ${title}`);
  if (description) head.push(`> ${description}`);
  if (canonical) head.push(`HTML version: ${canonical}`);
  return `${head.join('\n\n')}${head.length ? '\n\n' : ''}${text}\n`;
}

const cache = new Map();

// Cached by the rendered HTML itself, so config-dependent values (prices, origin) never go stale.
function renderMarkdownPage(file, canonical, renderHtml) {
  const html = renderHtml ? renderHtml(file) : fs.readFileSync(file, 'utf8');
  const key = `${canonical}\n${html}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const markdown = htmlToMarkdown(html, { canonical });
  if (cache.size >= 40) cache.delete(cache.keys().next().value);
  cache.set(key, markdown);
  return markdown;
}

// Returns { statusCode, headers, body } when the request should be answered with Markdown, else null.
function negotiateMarkdown({ pathname, accept, renderHtml }) {
  const wantsMdPath = /\.md$/.test(pathname) && pathname !== '/llm-context.md' && pathname !== '/setup-prompt.md';
  if (!wantsMdPath && !prefersMarkdown(accept)) return null;
  const page = resolveMarkdownPageFile(pathname);
  if (!page) return null;
  const canonical = `${ORIGIN}/${page.slug}`;
  const markdown = renderMarkdownPage(page.file, canonical, renderHtml);
  return {
    statusCode: 200,
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      Vary: 'Accept',
      Link: `<${canonical}>; rel="canonical"`,
      'Cache-Control': 'public, max-age=300',
      'X-Robots-Tag': 'noindex',
      'X-Markdown-Tokens': String(Math.ceil(markdown.length / 4)),
    },
    body: markdown,
  };
}

// Pages that have a Markdown twin advertise it, so an agent that fetched HTML can find it.
function markdownAlternateHeaders(pathname) {
  if (/\.md$/.test(pathname)) return null;
  const page = resolveMarkdownPageFile(pathname);
  if (!page) return null;
  return { Vary: 'Accept', Link: `<${ORIGIN}/${page.slug ? `${page.slug}.md` : 'index.md'}>; rel="alternate"; type="text/markdown"` };
}

module.exports = { htmlToMarkdown, negotiateMarkdown, markdownAlternateHeaders, prefersMarkdown, resolveMarkdownPageFile };
