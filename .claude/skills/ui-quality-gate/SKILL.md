---
name: ui-quality-gate
description: Verify a dashboard, landing page or site UI change with measured checks (WCAG AA contrast, tap targets, zero console and page errors) before calling it done. Use for any edit to public/*.html, dashboard styles, or the thumbgate.ai pages.
---

# UI quality gate

Idea borrowed from LeanUI's static verifier (WCAG contrast on design tokens) and its
rule that a UI change needs a live browser check showing 0 console errors and 0
uncaught page errors. Both are cheap here, and the site is graded daily on this
kind of thing (tap targets, contrast, agent files).

## Steps

1. **Contrast.** For every foreground and background token pair the change touches,
   compute the ratio. AA needs 4.5 for body text, 3.0 for large text and UI borders.

   ```bash
   node -e '
   const fs=require("fs");const css=fs.readFileSync(process.argv[1],"utf8");
   const L=h=>{const c=h.slice(1).match(/../g).map(x=>parseInt(x,16)/255).map(v=>v<=.03928?v/12.92:((v+.055)/1.055)**2.4);return .2126*c[0]+.7152*c[1]+.0722*c[2]};
   const R=(a,b)=>{const[x,y]=[L(a),L(b)].sort((p,q)=>q-p);return(x+.05)/(y+.05)};
   const v=n=>(css.match(new RegExp(n+":\\s*(#[0-9a-fA-F]{6})"))||[])[1];
   for(const p of process.argv.slice(2)){const[f,b]=p.split(":");console.log(p,R(v(f),v(b)).toFixed(2))}
   ' public/dashboard.html --text:--bg --text-muted:--bg-card --cyan:--bg-card
   ```

   Baseline on 2026-12-07 for `public/dashboard.html`: text on page 16.19, muted
   text on card 5.36, cyan on card 10.00, red on card 6.53. Anything under AA is a
   failure to fix, not a note.
2. **Tap targets.** Interactive elements are at least 44 by 44 CSS pixels on a 390
   pixel wide viewport. Check with Playwright (`require("playwright")` is installed;
   `chromium.launch()` needs no options) by reading `getBoundingClientRect()` for
   every `a, button, input, select`, and list the ones under 44.
3. **Zero errors in a real browser.** `npm run test:journeys:local` fails on any
   `pageerror` but only on console errors of the "Refused to execute/apply/load"
   kind, so a green run is not proof of zero console errors. Run it, then also load
   the page (dashboard included) in Playwright with `page.on("pageerror")` and an
   unfiltered `page.on("console")` listener that records every `type() === "error"`
   message, and require both lists to be empty.
4. **Look at it.** Take a screenshot at 390 and 1280 wide (`deviceScaleFactor: 1`
   for your own checking, `2` for one a person will see) and read it. A passing
   number on an unreadable page is still a fail.
5. **Report** the ratios, the under-44 list, the error lists (empty is a result,
   say `0`) and the screenshot paths. No receipt, no "looks good".

## Notes

- Local API server not running? See project memory `dashboard-local-browser-check`.
- After the merge, the deploy check in the `verify` skill still applies.
