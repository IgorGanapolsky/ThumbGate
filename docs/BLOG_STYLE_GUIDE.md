# ThumbGate blog style guide

How long-form posts on thumbgate.ai/blog are written and laid out. The approach is borrowed from the
research and engineering posts we admire most (Anthropic's, studied 2026-12-01: "Migrating the Messages
API to Rust", "Building effective agents", "Components of agent memory", "Redesigning source control").
We borrow **approaches only**. ThumbGate posts keep ThumbGate's dark theme, colors, mark and voice, and
never reuse another company's fonts, logo, layout chrome or copy.

Template: `public/assets/blog-article.css` + `public/assets/blog-article.js`.
Reference posts (once migrated): `public/blog/no-llm-in-the-gate.html`, `public/blog/process-over-outcome-gates.html`.

## What we measured on the posts we admire

| Element | What they do | What we do |
| --- | --- | --- |
| Reading width | Body column about 625px (roughly 70 characters a line) | `--measure: 40rem` (640px), 18px body |
| Body face | Serif body, sans headings, mono code | System serif body (Charter / Iowan / Georgia), system sans headings, mono eyebrows and code. No web fonts (CSP is `font-src 'self'`) |
| Figures | Break wider than the text column, caption under every figure | `.figure-wide` grows to 880px; every figure has a `<figcaption>` |
| Captions | Say what the figure shows **and** its caveat ("Dots are illustrative") | Caption = what it shows + one honest limit |
| Headings | Plain, often written as claims ("Dreaming can correct memory") | H2s are claims or questions a reader has; numbered by CSS |
| Contents | Numbered section index on long posts | Numbered "Contents" list after the summary on posts with 4+ sections |
| Meta | Published date, team, topic tags, "Updated" note when changed | Published, Updated, Author, reading time, topics |
| Method | Explains how it was verified before giving results | A "How we measured" section before any number |
| Limits | States weak spots plainly ("about a quarter of production inputs matched") | A "What this does not do" section in every post |
| Ending | Authors and acknowledgements, footnotes with back-links, related articles | Footnotes, acknowledgements, related posts, one CTA |

## Structure of a post

1. **Eyebrow** (series name, mono, small caps) then **H1** (under 70 characters, a claim, not a pun).
2. **Dek**: one or two sentences that say what the reader will learn.
3. **Meta row**: `Published Dec 1, 2026 · Updated … · Igor Ganapolsky · 8 min read`, then topic chips.
4. **The short version**: 3-5 bullets a busy reader can stop after. Each bullet is a finding, not a teaser.
5. **Contents** (numbered) when the post has 4 or more H2 sections.
6. **Body**. The problem, the idea, how it works (with a figure), how we measured, what we got wrong,
   what this does not do, what to do next.
7. **Footnotes**, **Acknowledgements**, **Related posts**, then **one** call to action.

## Writing rules

- **Numbers come with their method.** Every figure names the test, corpus or command that produced it
  and the date and version it was measured on. If a reader cannot re-run it, say so.
- **Say the weak result too.** Before/after beats after-only. Put the embarrassing number in.
- **One idea per section.** If a section needs two figures, it is probably two sections.
- **Show the real artifact.** Use real commands, real gate ids and real file paths, annotated with `#`
  comments, instead of pseudo-code.
- **Plain language.** Short sentences. No hype words ("revolutionary", "bulletproof", "every tool call").
- **Claims must match the product today.** Run `npm run docs:drift` and check
  `scripts/gates-engine.js` (`DEFAULT_HARD_BLOCK_GATE_IDS`) before stating what blocks and what warns.
- **Credit sources by link**, including the reviews and papers that changed our design.
- **Dates** as "Dec 1, 2026" in prose and ISO in JSON-LD (`datePublished`, `dateModified`).

## Figures and diagrams

- Inline SVG with a `<title>` and `role="img"`, using the CSS tokens (`currentColor`, `var(--cyan)`).
- Wide figures use `<figure class="figure-wide">`. Refer to them in the text as "(Figure 1)".
- Tables live in `<div class="table-wrap">` so they scroll sideways on a phone instead of the page.

## Markup cheatsheet

```html
<article class="post">
  <header class="post-head">
    <p class="eyebrow">Series name</p>
    <h1>Claim-shaped title</h1>
    <p class="dek">What the reader learns.</p>
    <p class="byline"><time datetime="2026-12-01">Dec 1, 2026</time> · Igor Ganapolsky · 8 min read</p>
    <ul class="topics"><li>PreToolUse</li></ul>
  </header>
  <aside class="summary"><h2>The short version</h2><ul>…</ul></aside>
  <nav class="toc" aria-label="Contents"><h2>Contents</h2><ol>…</ol></nav>
  <section id="…"><h2>…</h2>…</section>
  <figure class="figure-wide">…<figcaption><b>Figure 1.</b> …</figcaption></figure>
  <aside class="note">…</aside>                 <!-- a caveat or honesty note -->
  <section class="footnotes">…</section>
</article>
```

`blog-article.js` only adds a reading-progress bar and highlights the current section in the contents
list. Posts must read correctly with it switched off.
