# Repository layout

Every file and folder at the root of this repository is there because a tool, host, registry or the npm package reads it at that path, or because it is a top-level source area (`src`, `scripts`, `tests`, `docs` and the like). Everything else lives in a folder. `tests/root-entries.test.js` fails CI when a new root entry appears without a reason, and it checks that this page lists every allowed entry.

## Agent and editor folders

Each coding agent looks for its own folder or file at the project root, so these cannot move.

| Entry | Read by |
| --- | --- |
| `.agents` | Agent skills shared by Codex and other hosts that read `.agents/skills` |
| `.claude` | Claude Code: settings, hooks, commands, skills and rules |
| `.claude-plugin` | Claude Code plugin marketplace manifest |
| `.codex` | Codex hooks |
| `.cursor` | Cursor rules and hooks |
| `.cursor-plugin` | Cursor marketplace manifest |
| `.entire` | Entire checkpoints and agent guide |
| `.grok` | Grok Build project workflows |
| `.hermes` | Hermes project skills |
| `.opencode` | OpenCode agents and instructions |
| `.vscode` | VS Code MCP server config |
| `.thumbgate` | ThumbGate's own project settings (the repository uses its own gates) |
| `AGENTS.md` | Codex and other agents |
| `CLAUDE.md` | Claude Code |
| `GEMINI.md` | Gemini CLI |
| `REVIEW.md` | Claude Code review rules |
| `opencode.json` | OpenCode project config |
| `plugin.json` | Google Antigravity and Agent Plugins 1.0.0 root manifest (`agy plugin install`) |
| `SKILL.md` | Skill registries that read a skill from the repository root |
| `gate-program.md` | ThumbGate's session-start hard-block list, read from the project root |

## Git, GitHub, CI and review bots

| Entry | Read by |
| --- | --- |
| `.buildkite` | Buildkite self-hosted `mac-local` pilot pipeline (`.buildkite/pipeline.yml` must live at repo root) |
| `.github` | GitHub: workflows, templates, CODEOWNERS |
| `.githooks` | Local git hooks (`core.hooksPath`) |
| `.gitignore` | git |
| `.gitattributes` | Git, GitHub Linguist, and Linear Reviews diff categorization |
| `.changeset` | Changesets release notes |
| `.coderabbit.yaml` | CodeRabbit review bot |
| `.gitguardian.yaml` | GitGuardian secret scanning |
| `.graphifyignore` | Graphify code graph |
| `sonar-project.properties` | SonarCloud |
| `action.yml` | GitHub Marketplace (an action must define it at the root) |
| `playwright.config.js` | Playwright's default config for `npx playwright test` |

## Hosting and deploy

| Entry | Read by |
| --- | --- |
| `Dockerfile` | Railway image build |
| `.dockerignore` | Docker build context |
| `railway.json` | Railway service config |
| `netlify.toml` | Netlify pull-request previews (builds from `deploy/netlify`) |
| `vercel.json` | Vercel (turns its automatic git deploys off) |
| `.env.example` | Environment template for local setup |
| `.well-known` | Discovery files served by the site and shipped in the npm package |

## Package, legal and registries

| Entry | Read by |
| --- | --- |
| `package.json`, `package-lock.json` | npm |
| `README.md` | GitHub and npm |
| `LICENSE` | License (MIT) |
| `CHANGELOG.md` | Changesets and release notes |
| `CONTRIBUTING.md` | GitHub contributor guide |
| `SECURITY.md` | GitHub security policy and the desktop extension build |
| `DISCLOSURE` | npm's dual-use declaration, checked before each publish |
| `THIRD_PARTY_NOTICES.md` | Licenses of bundled third-party code |
| `glama.json` | Glama MCP registry |
| `smithery.yaml` | Smithery MCP registry |
| `mcpize.yaml` | MCPize registry |
| `server.json` | Official MCP Registry |

## Source and product folders

| Entry | Holds |
| --- | --- |
| `src` | Runtime source, including the hosted API |
| `bin` | The `thumbgate` CLI |
| `scripts` | Gate engine, tooling and release scripts |
| `config` | Gates, policies and the OpenAPI spec |
| `conformance` | Provider-attestation test vectors, kept here because `docs/specs/provider-execution-attestation-v1.md` publishes their URL as permanent |
| `adapters` | One folder per agent host |
| `integrations` | The PAX hook and Slack scripts; existing setups call them by this path, and PAX skips the gate if its hook can't start |
| `plugins` | IDE and marketplace plugins |
| `skills` | Agent skills shipped with the package |
| `commands`, `hooks` | Claude Code plugin commands and hooks (the plugin's default paths) |
| `public` | The thumbgate.ai site |
| `docs` | Documentation, designs, specs and evidence |
| `tests` | Unit, end-to-end and journey tests, golden shell tests and proofs |
| `evals` | Evaluation sets, benchmarks and verification harnesses |
| `marketing` | Public distribution files linked from thumbgate.ai, such as rule packs and skill listings |
| `deploy` | Deploy kits, including the Netlify preview build |
| `workers` | Cloudflare Workers |
| `infra` | Railway service roots (set in the Railway dashboard) |
| `vendor` | The vendored Elephant-Goldfish Model used for design reviews |
