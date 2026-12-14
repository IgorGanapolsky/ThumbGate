#!/usr/bin/env python3
"""Apply and verify the 14 Dec 2026 homepage hero/install fixes to public/index.html.

Each anchor must match exactly once and the result is checked before exit 0.
Idempotent: reports 'already applied' when the new markers are present.
"""
import re
import sys

PAGE = sys.argv[1] if len(sys.argv) > 1 else "public/index.html"
html = open(PAGE, encoding="utf-8").read()

MARKERS = ["getAttribute('data-copy')", "Nothing to copy", "@media (max-width: 560px)"]
if all(m in html for m in MARKERS):
    print("already applied: nothing to do")
    sys.exit(0)

RESOLVE = (
    "        // The copied text is the button's own data-copy first, then the install command,\n"
    "        // the plugin install line, and the code shown beside the button.\n"
    "        var own = btn.getAttribute('data-copy');\n"
    "        var text = '';\n"
    "        if (own && own.trim()) text = own;\n"
    "        else if (btn.hasAttribute('data-copy-install')) text = CMD;\n"
    "        else if (btn.hasAttribute('data-copy-plugin')) text = PLUGIN_CMD;\n"
    "        else if (shownCode) text = shownCode.textContent;\n"
    "        text = String(text || '').trim();\n"
)

GUARD = (
    "        // A button with nothing to copy never reports a copy: the hero \"Copy check\" used to\n"
    "        // hand the clipboard an empty string and still say it had copied (14 Dec 2026 review).\n"
    "        if (!text) {\n"
    "          flash('Nothing to copy');\n"
    "          return;\n"
    "        }\n"
)

NAV = """    /* Phones, signed in: the nav wraps onto a second line instead of pushing Get Pro off the right
       edge (browser review, 14 Dec 2026: Get Pro was cut off at 390px once Dashboard appeared). */
    @media (max-width: 560px) {
      .nav-inner { flex-wrap: wrap; gap: 8px 10px; padding: 8px 0; }
      .nav-links { flex: 1 1 auto; min-width: 0; flex-wrap: wrap; justify-content: flex-end; }
      #navPaidLoginBtn, #navPaidDashboardLink, .nav-buy { flex: 0 0 auto; }
      #navPaidDashboardLink { max-width: 100%; }
    }
"""


def sub1(pattern, repl, text, flags=0):
    new, n = re.subn(pattern, lambda m: repl(m) if callable(repl) else repl, text, count=1, flags=flags)
    if n != 1:
        sys.exit("anchor did not match exactly once: %r" % pattern[:70])
    return new


# 1. the copy handler reads data-copy and never reports an empty copy
html = sub1(r"        var text = btn\.hasAttribute\('data-copy-install'\)[^\n]*\n", lambda m: RESOLVE, html)
html = sub1(r"        var fallback = function \(\) \{\n", lambda m: GUARD + m.group(0), html)

# 2. one "Watch it learn" button: drop the immediate duplicate
html = sub1(
    r'\n( *<button type="button" class="button-pro" id="hero-play"[^\n]*\n) *<button type="button" class="button-pro" id="hero-play"[^\n]*\n',
    lambda m: "\n" + m.group(1),
    html,
)

# 3. one requirements line, with the check-yours link under the command box
html = sub1(
    r'(<p class="hero-note" style="margin:10px 0 0;">Needs Claude Code 2\.1\.292\+ and Node 18\.18\+)(\. No account\. Free\.</p>)',
    lambda m: m.group(1) + ' (<a href="#install">check yours</a>)' + m.group(2),
    html,
)
html = sub1(
    r'          <p class="hero-proof hero-proof-small">Needs Claude Code 2\.1\.292\+[^\n]*\n',
    '          <p class="hero-proof hero-proof-small"><a href="/grok">Using Grok Build instead?</a></p>\n',
    html,
)

# 4. the whole command box above the hero video
video = re.search(r'          <figure class="hero-video">\n.*?</figure>\n', html, re.S)
if not video:
    sys.exit("hero video block not found")
block = video.group(0)
html = html.replace(block, "", 1)
html = sub1(
    r'(<a href="/learn/learning-replay"[^\n]*\n          </div>\n)',
    lambda m: m.group(1) + block,
    html,
)

# 5. the nav wraps at phone widths instead of clipping Get Pro
html = sub1(r'(    @media \(max-width: 360px\) \{[^\n]*\n)', lambda m: m.group(1) + NAV, html)

open(PAGE, "w", encoding="utf-8").write(html)

hero = html[html.index('<section class="hero">'):]
hero = hero[:hero.index("</section>")]
cta = re.findall(r'data-cta-id="([^"]+)"', html)
ids = re.findall(r'\sid="([^"]+)"', html)
handler = html[html.index("function copiedMsg"):]
checks = [
    ("requirements line once in the hero", hero.count("Needs Claude Code 2.1.292") == 1),
    ("2.1.292 once in the hero", hero.count("2.1.292") == 1),
    ("one Watch it learn in the hero", hero.count("Watch it learn") == 1),
    ("command box before the video", hero.index('class="hero-install"') < hero.index('class="hero-video"')),
    ("no duplicate data-cta-id", len(cta) == len(set(cta))),
    ("no duplicate element id", len(ids) == len(set(ids))),
    ("copy handler reads data-copy", "getAttribute('data-copy')" in handler),
    ("empty copy refuses before the clipboard", handler.index("Nothing to copy") < handler.index("navigator.clipboard")),
    ("nav wrap rule present", "@media (max-width: 560px)" in html and ".nav-inner { flex-wrap: wrap" in html),
]
for name, ok in checks:
    print(("PASS  " if ok else "FAIL  ") + name)
if not all(ok for _, ok in checks):
    sys.exit("verification failed after patching")
print("patched %s (%d bytes)" % (PAGE, len(html.encode("utf-8"))))
