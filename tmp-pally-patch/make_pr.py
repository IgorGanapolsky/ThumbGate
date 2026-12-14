import json
import os
import pathlib
import urllib.error
import urllib.request

OUT = pathlib.Path(os.environ.get('OUT', '/tmp/out'))
REPO = os.environ['REPO']
TOKEN = os.environ['GH_TOKEN']
HEAD = 'fix/restore-cli'


def section(name, title, limit=6000):
    path = OUT / name
    text = path.read_text(errors='replace') if path.exists() else '(missing)'
    text = text[:limit].rstrip()
    return f'### {title}\n\n```\n{text}\n```\n'


body = '\n'.join([
    'Restores the full `bin/cli.js` on main and wires `thumbgate review`, `thumbgate session-review` '
    'and `thumbgate rollback <proposal-id>` into the command switch and the help map.\n',
    section('patch.txt', 'What the patch changed'),
    section('diffstat.txt', 'Files in this PR'),
    section('tests.txt', 'Checks run', limit=14000),
    section('truncation.txt', 'Same-window truncation scan'),
    '### Rollback\n\n'
    '`git revert <merge-commit>` on main returns `bin/cli.js`, `scripts/session-review.js`, '
    '`tests/session-review-phase1.test.js` and `package.json` to their state at `379c6612`. '
    'Nothing in this PR publishes a version, tags a release, changes stored data or finishes the '
    'npm publication blocker. `thumbgate rollback` itself restores a journaled applied change from '
    'its backup and refuses a backup whose bytes do not match the journaled sha256.\n',
    '### Deliberately left alone\n\n'
    '- No version bump and no tag; the change is recorded in `.changeset/pally-cli-rollback.md`.\n'
    '- `feat/session-review-phase1` and its pull request #6253 are untouched: this branch carries '
    'that entry point and its test forward so the CLI wiring has something to call.\n'
    '- No other file restored, since the truncation scan found no file of the same kind.\n',
])[:60000]

payload = json.dumps({
    'title': 'fix(cli): restore bin/cli.js and wire the review commands',
    'head': HEAD,
    'base': 'main',
    'body': body,
}).encode()


def call(url, data=None):
    req = urllib.request.Request(
        url,
        data=data,
        headers={
            'Authorization': f'token {TOKEN}',
            'Accept': 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'User-Agent': 'pally',
        },
    )
    with urllib.request.urlopen(req) as response:
        return json.load(response)


try:
    data = call(f'https://api.github.com/repos/{REPO}/pulls', payload)
    print(f"PR #{data['number']} {data['html_url']}")
except urllib.error.HTTPError as exc:
    detail = exc.read().decode('utf-8', 'replace')
    print(f'PR creation failed: {exc.code} {detail[:1500]}')
    try:
        existing = call(f'https://api.github.com/repos/{REPO}/pulls?state=open&head=IgorGanapolsky:{HEAD}')
        for pr in existing:
            print(f"existing PR #{pr['number']} {pr['html_url']} {pr['title']}")
    except Exception as inner:  # noqa: BLE001
        print(f'could not list existing PRs: {inner}')
    raise SystemExit(1)
