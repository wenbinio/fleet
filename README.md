# Fleet

Version **0.16.2**

Run a task across several model providers, compare their answers and inspect the history from one MCP server. For code changes, Fleet can give each task its own Git worktree and require an independent review of the result.

[Setup](#new-device-in-three-steps) · [Claude Code commands](#quickstart) · [Review a change](docs/recipes/review-local-shot.md) · [Run the tests](#development)

## New device, in three steps

1. Install Git and Node.js 24 or newer. Clone the repository and open it.

   ```sh
   git clone https://github.com/wenbinio/fleet.git
   cd fleet
   ```

2. Preview configuration for a minimal Codex setup. Review which tools Fleet found and which changes it proposes.

   ```sh
   node install.mjs --plan --profile minimal --host codex
   ```

3. To use that configuration, run `node install.mjs --apply --profile minimal --host codex`. Complete any provider sign-ins yourself, then repeat the preview to verify the setup. For Claude Code, see the [plugin commands](#quickstart).

Lost a subscription? `node install.mjs --apply --off grok`. Moving harness? `--apply --host codex`.

## What it is

Fleet is self-contained: Claude Code gets its plugin, skills and merge guard; Codex, Grok, agy, Cursor and other
MCP clients use the same server and run history. No agent-toolkit checkout is required after splitting this folder.

```bash
node install.mjs --plan --json
node install.mjs --apply --profile lok --host claude --host codex --host grok
node install.mjs --apply --profile minimal --host codex
node install.mjs --apply --off grok
node install.mjs --remove --host codex
```

`lok` enables all backends; `minimal` enables Codex and API only. Machine overrides live in
`$FLEET_HOME/fleet/profile.json`. Disabled backends disappear from MCP schemas, menus and CLI help, and cannot
start jobs. Removal unregisters selected hosts and removes owned links/managed rules; it keeps history unless
`--purge` is explicit. Generic clients receive configuration and rule snippets to paste and remove manually.

`lok` includes Claude, Codex, Grok and agy hosts and uses `autoApprove: "read-only"`; `minimal` uses `"none"`.
Only fleet tools annotated read-only are approved in Codex and agy. Existing Codex tool tables are preserved,
including explicit prompt settings. Claude stays interactive; Grok has no documented per-tool approval rule.
Applying `none` or removing a host deletes those read-only grants for the selected host. Other rules and
mutating-tool approvals are untouched; the installer never grants ask, steer, interrupt, review, shot or deploy-wait.
The first change to each settings file creates a `.fleet-backup` containing its original bytes.

The installer reports `done`, `auto`, and `needs-you` steps. It never performs logins, remote tool installations,
PATH changes or sound downloads. `--set-key openrouter` uses a hidden Windows secure prompt and DPAPI; elsewhere
set `OPENROUTER_API_KEY` privately. `--with sound` prints separate SAO/MOSS venv and model download recipes.
Remote agy/DeepSeek installer commands are not bundled: follow their official installer, then the reported login
step. agy gets MCP only until a documented rules/skills location is available.
Sound recipes use the bundled `backends/sound/{sao,moss}/requirements.lock.txt` files. SAO requires Python 3.13
(captured on 3.13.12) and CUDA 12.4 wheels; MOSS requires Python 3.12 (captured on 3.12.15), `uv` and CUDA 12.8
wheels with `unsafe-best-match`. Existing configured venvs are retained and checked for the required minor.
MOSS source is checked out at `934d6826b084c46a0d033402174d5f8ac4ed2519` and installed editable with `--no-deps`;
do not upgrade its pinned Torch, Transformers or NumPy. Downloads use SAO revision
`f21265c1e2710b3bd2386596943f0007f55f802e` and MOSS revision `e35df4d82fbe87fcd5d14e5d100e349c0c3c076d`.
These are manual `needs-you` steps, never installer actions. The bundled SAO loader also uses its pinned revision.
Web backend checks read saved state/config and resolve Chrome's path; they never launch Chrome, including
for a version query.

`FLEET_HOME` defaults to `~/.agent-toolkit`; the old `AGENT_TOOLKIT_HOME` override still works. Runtime config,
keys, browser profiles and model caches retain their existing locations. Shared fleet data is now `fleet/` within
that home, regardless of `CLAUDE_PLUGIN_DATA`. First use copies the old
`~/.claude/plugins/data/fleet-agent-toolkit` folder into an empty shared folder and keeps the original. Old run paths
remain readable; the merge guard and verdict writer use legacy approvals when only the old store has them.
Each MCP/CLI startup also copies any missing legacy run folders, leaving existing shared runs and originals intact.

Every child process receives `FLEET_WORKER=1`. Workers retain read-only fleet tools but cannot start, steer or
interrupt fleet jobs through MCP; ask, review, shot and deploy-wait CLI commands refuse them. Codex workers disable fleet MCP per invocation
unless user configuration is already ignored. Grok's bundled local documentation only describes persistent MCP
disable commands, so its worker restriction uses the inherited environment without editing Grok configuration.

Runtime layout: `core/lib/`, `core/bin/`, `core/deepseek/`, `backends/advisor/`, and bundled sound scripts under
`backends/sound/`. Configured advisor and sound paths remain authoritative. In agent-toolkit, all old `bin/`,
`lib/`, and advisor launch paths remain compatibility shims; root `setup.mjs` delegates its fleet steps here.

Mistral Vibe is available as `vibe` on Lok's Mistral account: `zai-glm-5-3-flash` by default, or `mistral-medium-3.5`. It edits files without shell; use `readOnly` for audits. Supports resume and four live jobs. Install and sign in yourself with `uv tool install mistral-vibe` then `vibe --setup`. [Recipe](docs/recipes/vibe.md).

## Review, local inference and browser checks

`fleet_review` / `fleet review` sends an inline diff to several reviewers and returns a background wait command.
Wait and `fleet_run` show agreed findings; `fleet_transcript` retains individual answers and failures. Reviews marked
private, or matching profile `privatePaths`, replace free API reviewers with a ready local model or drop them with a notice.

`fleet ask --backend local` uses the existing verified Qwen / llama.cpp installation selected by
`FLEET_LOCAL_ROOT` > config `local.root` > legacy `local.folder` > `D:/AI/Qwen3.8-Abliterated` (Windows only).
Other platforms require an explicit root. The server uses `127.0.0.1:8088`, with no key or provider cost. It starts through `Start-Qwen.ps1`
when needed, never opens chat, and sleeps after five idle minutes. Low free VRAM is an offload note, not a refusal;
sound waits until Qwen sleeps. Startup health polling has a separate 240-second deadline; generation defaults to
20 minutes (`timeout` / `--timeout` in seconds). `fleet_status` shows startup and generation phases.
Optional effort is low, medium or high. Ollama remains an explicit alternative;
fleet never imports the GGUF or downloads another copy.

`fleet_shot` / `fleet shot` saves responsive PNGs; `fleet_deploy_wait` / `fleet deploy-wait` waits for a marker and
optionally reports Workers Builds checks. Both use fresh headless Chrome profiles over DevTools pipes and delete them
after use. They never attach to an existing browser or deploy anything. See [usage and configuration](docs/recipes/review-local-shot.md).

`image` uses Codex Sol by default. For paid OpenRouter images, set `provider: "openrouter"`, an exact model id
and `maxCostUsd`; fleet checks endpoint prices first and saves decoded image artifacts and actual cost. The cap
checks an estimate, not a guaranteed charge. `fleet_accounts` lists image prices after the Codex row.
See [OpenRouter image options and examples](docs/recipes/openrouter.md#images).

The existing Claude dispatch workflow follows.

**Claude plans, reviews, and integrates; Codex writes the code — and nothing lands until an adversarial reviewer independently re-runs the tests and passes it.**

Fleet is a Claude Code plugin that treats LLM-generated code as an untrusted supply chain. You describe the work; Claude drafts grounded task specs and dispatches OpenAI Codex (`gpt-5.6-sol`) workers; each worker runs in its own isolated Git worktree; the Claude driver verifies the result *outside* Codex's sandbox; a separate adversarial reviewer re-runs the verification independently before anything is approved; and only approved work is integrated — landing as one verified, staged diff in your working tree, exactly like a native Claude Code edit.

```text
you describe work
   └─ Claude writes grounded, single-concern task specs
        └─ Codex workers (parallel, isolated worktrees) write code
             └─ driver verifies OUTSIDE Codex's sandbox
                  └─ adversarial reviewer re-runs verify independently → approve / needs_work / reject
                       └─ only approved branches integrate → one staged, verified diff in your tree
```

## Quickstart

For the Claude Code plugin, run these commands in an interactive session.

```text
/plugin marketplace add wenbinio/fleet
/plugin install fleet@agent-toolkit
/fleet:setup
```

The [marketplace manifest](.claude-plugin/marketplace.json) names the marketplace `agent-toolkit`. Run `/reload-plugins` if the commands have not appeared yet.

| Task | Example | What to expect |
| --- | --- | --- |
| Ask one model | `/fleet:ask codex explain the date parser` | A single job with a transcript |
| Compare answers | `/fleet:fan codex grok` | Several models answer the same read-only prompt |
| Work in your checkout | `/fleet:delegate codex simplify the date parser` | Steer a live session and review the changes yourself |
| Work in isolation | `/fleet:dispatch codex fix the failing date parser test` | A separate worktree, verification and independent review |

## Requirements

- Git and Node.js 24 or newer, as specified in [package.json](package.json).
- An MCP client or the standalone runner. The slash commands above use Claude Code.
- Sign-in or an API key for each provider you enable. The `delegate` and `dispatch` skills use Codex. Live delegation also needs its app-server transport.

## Architecture at a glance

- [MCP server](mcp/fleet-mcp.mjs) exposes tools for the enabled backends.
- [Skills](skills/) define the workflows for setup, single jobs, comparisons, live coding and isolated changes.
- [Task runner](runner/task-runner.mjs) manages worktrees, execution, verification and transcripts for dispatched tasks.
- [Review and integration](skills/dispatch/SKILL.md) records a verdict for the reviewed commit. The [merge guard](#the-merge-guard) checks that verdict for supported merge commands.
- [Attribution](#attribution) documents the vendored transport.

### How work lands: the stage ladder

The default `stage` integration mode is the flagship behavior. Approved branches are applied in verdict order via a temp-commit ladder; the full project verification runs after each application; a red verify parks that branch and rolls back only its own temp commit; and a final `git reset --soft` collapses everything that passed into one staged, uncommitted diff. (`--skip-reverify-single` skips the redundant post-application verify when exactly one approved branch is staged; multi-branch ladders always re-verify every rung.) **No fleet commits remain in your history** — you inspect the diff and commit when you're ready, just like native in-editor work. (`commit` mode leaves per-branch merge commits; `manual` mode integrates nothing and hands you the branches.)

### Observability

Each Codex worker gets a transcript — prompt, command timeline with exit statuses, patched files, final message, and token/duration usage — and the run report links to each one. Workers are non-ephemeral, so sessions also appear in the Codex app, and you can interrogate one afterward:

```sh
codex exec resume --disable plugins -c mcp_servers.node_repl.enabled=false -m <model> -c model_reasoning_effort="<effort>" <sessionId>
```

Every fleet commit also carries `Fleet-Task:` and `Codex-Session:` trailers, so the fleet log and your git history form a traceable audit trail in both directions.

### Windows: workers that can talk but cannot run commands

Bundled plugins and `[mcp_servers.node_repl]` can start `node_repl.exe`; Windows sandbox setup checks its ACL before **every command** and cannot open the running executable for writing. Such workers may still answer or generate images while commands and file writes fail with `setup refresh had errors`. Workers default to `isolation: "plugins-off"` (`--disable plugins -c mcp_servers.node_repl.enabled=false`), preserving other user config; `"ignore-user-config"` drops user config and requires an explicit model on exec (app-server falls back to plugins-off with a result note); `"none"` retains plugins and MCP settings. Isolation prevents the worker from starting these helpers, but the Codex desktop app can still hold the executable open: close the app, or explicitly choose `windowsSandbox: "unelevated"`, **a weaker sandbox** (`elevated` is also supported; unset preserves the user's setting). Setup tries plugins-off, then plugins-off + unelevated on Windows, then config-free exec if needed; it records unelevated only with `/fleet:setup --allow-unelevated`. Results identify `failureReason: "sandbox_setup_failed"`, give these remedies, and skip automatic continuation/correction retries. Windows sandboxed workers also run as a different user, so git may fail with `dubious ownership`: the driver runs git, not Codex.

### MCP surface

Use Node.js 24 or newer. The [server](mcp/fleet-mcp.mjs) exposes the following tools according to your profile and worker permissions.

| Purpose | Tools |
| --- | --- |
| Check available models and sign-ins | `fleet_accounts` |
| Start work and inspect a run | `fleet_ask`, `fleet_runs`, `fleet_run`, `fleet_status`, `fleet_transcript` |
| Steer or stop a running job | `fleet_steer`, `fleet_interrupt` |
| Review code and check a deployment | `fleet_review`, `fleet_shot`, `fleet_deploy_wait` |

## The merge guard

The merge guard is an **advisory seatbelt, not a security boundary.** It gates Claude's own shell-tool calls only; it never touches commands you run in your own terminal. It matches `git merge` and `git merge --squash` of `codex/*` branches and checks verdicts keyed to the branch tip SHA. A recorded branch whose tip no longer matches its reviewed SHA is blocked as unreviewed — the branch changed after review. Fail-open is limited to unknown repositories, unknown branches, missing or corrupt state, and guard errors (a guard bug must never brick an unrelated merge). Rebase, cherry-pick, and pull are not matched. The dispatch pipeline's verdict-and-verification protocol is the real enforcement; the guard is a backstop.

## Cloud sandboxes

Cloud sessions cannot run `/plugin`. To expose Fleet to claude.ai/code sessions, check this exact block into `.claude/settings.json` in any repository that should have access:

```json
{
  "enabledPlugins": { "fleet@agent-toolkit": true },
  "extraKnownMarketplaces": {
    "agent-toolkit": {
      "source": { "source": "github", "repo": "wenbinio/fleet" }
    }
  }
}
```

Add `OPENAI_API_KEY` as an environment secret. Skills and agents load in cloud sandboxes, and hooks (including the merge guard) fire in cloud sessions with `CLAUDE_CODE_REMOTE=true` set — though cloud guard behavior is on the untested-at-release list below. Without a key, the plugin uses the Claude-only fallback. Cloud data-directory persistence may require rerunning `setup` per session.

## Costs

Codex worker usage bills to your OpenAI plan. Fleet runs also consume Claude tokens for planning, the driver and reviewer agents, verification, and integration.

## Limitations & release status

- **Untested at release:** the POSIX driver path, the second-Windows-machine path, and the cloud sandbox surface (including cloud merge-guard behavior). Those first runs *are* the validation for those environments.
- The merge guard is advisory and covers only `git merge`/`git merge --squash` of `codex/*` through Claude's tools — rebase, cherry-pick, pull, and your own terminal are outside its scope by design.
- Codex's sandbox cannot reliably run local toolchains, so **task specs must never ask Codex to run tests** — the driver verifies outside it. This is baked into the spec-writing rules.
- The `exec` transport feeds the prompt via stdin/temp file (v0.4.1), so the Windows ~32 KB command-line cap no longer applies; the app-server transport sends prompts over JSON-RPC and is preferred when available.
- For other model providers use `ask` or `fan`. The verified code dispatch workflow uses Codex.

## Development

The runner has a hermetic test suite that needs no real Codex — `test/mock-app-server.mjs` replays a captured app-server wire transcript, and the guard matrix is scripted:

```sh
npm test
```

CI runs the suite on Ubuntu and Windows (`.github/workflows/ci.yml`).

## Standalone runner

The runner works outside a Claude session. It performs only the *dispatch* phase (worktrees, Codex turns, verify, one correction, checked commit, transcripts) — review and integration remain the dispatch skill's job:

```sh
node runner/fleet-runner.mjs --batch batch.json
```

The batch is `{repo, codexExe, backend, tasks:[{id, spec, verify?}], model?, effort?, isolation?, windowsSandbox?, timeoutMinutes?}`; results are written to the run's external output directory. `isolation` accepts `plugins-off` (default), `ignore-user-config`, or `none`; `windowsSandbox` accepts `elevated` or `unelevated` and applies on both transports in every isolation mode as `-c windows.sandbox="<value>"`. Unknown values are errors. Config and batch fields use the same names; delegate task JSON accepts both too. `ignore-user-config` always requires a non-empty `model` and never implicitly sets the Windows sandbox.

## Attribution

The app-server transport and sessionful-worker layer under `vendor/dynamic-workflows-codex/` are **vendored verbatim** from [scasella/claude-dynamic-workflows-codex](https://github.com/scasella/claude-dynamic-workflows-codex) (MIT, © Stephen Casella). Their license and provenance are preserved in [`vendor/dynamic-workflows-codex/LICENSE`](vendor/dynamic-workflows-codex/LICENSE) and [`vendor/dynamic-workflows-codex/NOTICE.md`](vendor/dynamic-workflows-codex/NOTICE.md). Fleet claims no authorship of those files.

## License

Released under the [MIT License](LICENSE). Copyright 2026 wenbinio.
Vendored code under `vendor/` retains its own upstream MIT license and copyright (see `vendor/dynamic-workflows-codex/`).

## Runner CLI modes

The standalone runner (`node runner/fleet-runner.mjs`) has five modes:

- `--batch <batch.json>` — run a fleet batch. Prints one `[fleet] <task> <state>` progress line per task transition on stderr, and rewrites `results.json` atomically after each task completes (`complete: false` until the run ends), so an interrupted run always leaves salvageable state. Ctrl-C interrupts active workers cleanly and records unfinished tasks as `interrupted`.
- `--resume <batch.json>` — re-run a batch, skipping tasks already `done` whose branch tip still matches the recorded commit; stale worktrees/branches of non-done tasks are cleaned before re-dispatch.
- `--probe` — verify app-server end-to-end (initialize, model list, ephemeral read-only turn with a successful shell command); used by `setup`. Pass `--codex-exe`, `--model`, `--effort`, `--isolation`, and optional `--windows-sandbox` from the passing smoke.
- `--smoke` — run the exec shell smoke and select working isolation settings. Pass `--codex-exe`, `--model`, and `--effort`; `--allow-unelevated` explicitly permits selecting the weaker Windows sandbox. JSON output reports attempts and the settings to save to config; a chat-only worker fails.
- `--cleanup <batch.json>` — remove the batch's worktrees (`--delete-branches` additionally deletes unmerged `codex/*` branches). Prints a JSON summary.

## Changelog

- **0.6.2** — Isolate Codex worker plugins/MCP helpers by default, support explicit Windows sandbox overrides, classify sandbox setup failures with remedies, and require a shell-execution setup smoke with opt-in for the weaker unelevated sandbox.
