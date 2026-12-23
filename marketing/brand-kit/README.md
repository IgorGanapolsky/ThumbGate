# ThumbGate post brand kit

Every post on every channel ships with at least one strong visual and one specific CTA
(Igor, 2026-12-10). This kit makes that cheap for every agent.

## Render a visual (no paid tools)

```bash
node marketing/brand-kit/render.js <cover|flow|meme|quote|chart> spec.json out.png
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

## Attaching on a signed-in site (verified 2026-12-10)

X, TikTok, Bluesky and Substack block `fetch` to GitHub raw, and the clipboard/OS dialog routes fail. What works:

1. `node marketing/brand-kit/render.js <template> spec.json frag.json --fragment` (a ~5 KB JSON of self-contained HTML).
2. In the signed-in tab, run `page-attach.js` then `await tgAttach(frag, 'name.png')` through javascript_tool. It rasterises in-page (SVG foreignObject to canvas to PNG) and sets the file input. No network.
3. Per site: X reply/compose has a file input, so `tgAttach` works as is. Bluesky has no input until you click the image icon (native dialog, avoid): dispatch a `paste` ClipboardEvent with the File on the composer's contenteditable instead (it can attach twice, remove the duplicate). Substack: paste event on `.ProseMirror` after a real click puts the caret at the end of the paragraph; the social preview image goes in Post settings > Social preview > Edit (file input appears), and the cover is 1200x630 (`"h":630` in the cover spec).
4. Add alt text on every image. Confirm the post shows the image before reporting it.
5. X cannot edit a live post: reply under it with the visual and the CTA instead of deleting.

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

## Ask me first

<a href="../../public/media/ask-me-first.mp4"><img src="../../public/media/ask-me-first.webp" alt="Ask me first. A thumbs-down flags a simulated send without approval." width="216"></a>

**Stop the repeat send. Keep the preview.** A script sent a notice before review. After a sample thumbs-down, ThumbGate warned on the retry by default. With blocking enabled it denied that same send in a fresh session. Changing the flag to `--preview` still wrote a draft.

[Watch the 26.5-second replay](../../public/media/ask-me-first.mp4) · [Poster](../../public/media/ask-me-first.webp) · [English descriptions](../../public/media/ask-me-first.vtt) · [Try ThumbGate](https://thumbgate.ai/install)

This local demonstration used the ThumbGate 1.104.1 hook, synthetic agent events and a simulated outbox. “Ask me first” paraphrases the feedback. No email was sent. Blocking was opt-in with `THUMBGATE_THUMBS_DOWN_BLOCKS=1`. Adding “Preview before sending” to the feedback yielded a warning even with that setting enabled.
