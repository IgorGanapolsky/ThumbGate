# ThumbGate post brand kit

Every post on every channel ships with at least one strong visual and one specific CTA
(Igor, 2026-12-10). This kit makes that cheap for every agent.

## Render a visual (no paid tools)

```bash
node brand-kit/render.js <cover|flow|meme|quote|chart> spec.json out.png
```

| Template | Size | Use it for | Spec fields |
|---|---|---|---|
| `cover` | 1200x800 (3:2) | Substack/Medium/dev.to cover, LinkedIn lead image | kicker, title, subtitle |
| `flow` | 1200x675 | The rule or process in the post as a diagram | title, steps[{label,sub,kind: do/gate/person}], note |
| `meme` | 1080x1080 | Two-panel meme about a real failure | top{who,text}, bottom{who,text}, caption |
| `quote` | 1200x675 | Pull quote card | text, attribution |
| `chart` | 1200x675 | Bar chart from REAL data | title, source (required), bars[{label,value}] |

Examples with the Dec 10 "check before asking" post are in `examples/`.
Palette: bg #080b10, green #56e39f, cyan #38d7ff, alert #ff6b6b. Font: Inter.

## Rules

1. A visual must carry information the prose cannot: a diagram of the rule, a chart of real data, or a meme of a real failure from our own use. No stock photos, no generic AI art.
2. Memes: only about a failure we actually had, in our own words. Never on a security or reliability claim, and never a number or claim the post does not already support.
3. Charts: only real numbers with a named source on the image. No example data in a published chart.
4. Always add alt text that says what the image shows.
5. Honest claims only (see `config/product-facts.json`). No traction implied.
6. Respect the LinkedIn cap: one post per hour across all threads.

## CTA blocks (pick one, make it specific to the post)

- Long form: button labelled **"Try ThumbGate: turn a thumbs-down into a rule"** linking to `https://thumbgate.ai/?utm_source=<channel>&utm_medium=social&utm_campaign=<post-slug>`
- Short form: `Turn your next thumbs-down into a check your agent can't skip: thumbgate.ai`
- Question CTA: `What's the one question your agent asks that it could have looked up? Reply and I'll show the rule. thumbgate.ai`
- LinkedIn: link goes in the first comment, post body names the action ("link in the first comment").
- Install CTA: `npx thumbgate init` (verify it still works before using).

## Per-channel minimum

| Channel | Visual | CTA |
|---|---|---|
| Substack | cover + diagram + pull quote (+ meme when it is a real failure) | button near top and bottom |
| LinkedIn | one image (diagram/cover) | first comment link |
| X, Bluesky, Threads | one image, alt text | link in post or reply |
| Instagram | square meme or quote card | link in bio + caption |
| Medium, dev.to | cover + diagram | closing CTA + canonical link |
| TikTok captions | cover frame text matches the hook | CTA in caption |
