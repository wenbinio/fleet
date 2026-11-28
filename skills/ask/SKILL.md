---
name: ask
description: Run one job on codex, agy, grok, deepseek, vibe, chatgpt, api, local, image, sound or advisor — args: backend, then the task — and report the answer honestly.
---

Fleet root: use `${CLAUDE_PLUGIN_ROOT}` in Claude Code; elsewhere use the fleet root in your AGENTS.md fleet block. Set `FLEET_ROOT` to that path for the commands below.

# One job on one backend

Arguments: `<backend> <task>`. If the backend is missing, pick by Lok's rules: building code goes to `codex`
(Astra); read-only audits, art checks and second opinions go to `agy` (cheap) or `grok`; `deepseek` takes cheap
extra jobs; `api` is for text-only questions to many models (free by default).

## Write the prompt

Ground it first: exact files, the question or change, allowed files, and what "done" means. Put long prompts in a
file outside the target repo and pass `promptFile`. Never ask a worker to run tests, git or commits; you run them.

- **codex** edits `cwd` (workspace-write) unless `readOnly`. Defaults: model `astra`, effort `high`. Use `sol` for
  research or audits, `luna` for cheap checks against given ground truth, and `xhigh` effort rarely.
  To continue the same Codex session, pass `resume: <earlier runId>`.
- **agy is read-only. Never ask it for code.** Plan mode only. Default model `gemini-4-hydrogen`
  (Hydrogen, fast, on every plan); pass `gemini-4-argon` for a harder question. The runner
  adds the no-shell line ("use only your file-reading tool… never run shell commands"); keep it, because Gemini
  reaches for the shell and gets denied. Point it at folders with `addDirs`/`cwd`. Use `jsonSchema` for
  structured output; `minChars` turns a too-short reply into `plan_only`. Long prompts are fine (the runner sends
  anything over 16,000 characters on stdin). At most 4 agy jobs at once. Argon works here too (`gemini-4-argon-low|medium|high`; Low and
  High tested 2026-10-31), but use it only when Lok asks for Argon.
- **grok is read-only too.** Its sandbox doesn't work on Windows, so the runner removes its shell and write tools.
  Default model `grok-4.7`. Each call costs tens of thousands of tokens, so ask everything in one prompt. To
  continue a session, pass `resume: <earlier grok runId>`. At most 4 at once.
- **chatgpt** uses Lok's ChatGPT chat allowance (separate from Codex): always GPT-6 at full power, about a minute a
  job, one at a time and at most 30 an hour. Text plus optional `files` to attach; no repo access. Use it for hard
  questions worth the wait. `paced` or `limit` means wait; never work around a CAPTCHA (`waiting_for_lok`).
- **local** is Lok's Qwen 3.8 27B on this machine (`D:\AI\Qwen3.8-Abliterated`): text only, free, nothing
  leaves the PC, so it's the place for private material. About 30–60 s a job; it shares the GPU with sound, so a
  `gpu_busy` refusal means wait. → `docs/recipes/local.md`
- **vibe** edits `cwd` without shell; `readOnly: true` for audits. Default `zai-glm-5-3-flash`, also `mistral-medium-3.5`; no effort flag. Up to 4 jobs; `maxTurns` 1–200 (default 40), `timeout` seconds (default 1200), `resume: <earlier vibe runId>`. Report `denials` even on `done`; a denied edit did not succeed. See `docs/recipes/vibe.md`.
- **deepseek** edits `cwd`. Models `deepseek-flash` (default) and `deepseek-v4-pro`.
- **local** is private text inference on the existing Qwen / llama.cpp server, no key or provider cost.
  Optional effort is low, medium or high. It shares the GPU with sound and sleeps after five idle minutes;
  never copy its GGUF into Ollama or stop the model after each job.
- **api** sends text only: no files, no `cwd`. Put what it needs into the prompt.
  - With no model it uses OpenRouter's **free** router and records which model answered.
  - A paid model runs only if you name its exact id and set `maxCostUsd`, and only for a reason you state.
  - **Never send private material to free models** (client work, school documents, unreleased work, keys): they
    may log or train on it.

Related tools: `fleet_review` (a diff to 2–3 cheap reviewers; only agreed findings come back), `fleet_shot`
(phone/desktop screenshots, paths only), `fleet_deploy_wait` (poll a live file for a marker). Recipes in
`docs/recipes/review.md` and `web-checks.md`.

## Run and wait

Load the tools in one ToolSearch call: `select:mcp__plugin_fleet_fleet__fleet_ask,mcp__plugin_fleet_fleet__fleet_run,mcp__plugin_fleet_fleet__fleet_transcript`.
Before an edit job, note `git status --porcelain` in the repo, so you can tell the worker's changes from ones that
were already there.

A fleet round trip costs you about 10k tokens. For a quick lookup in one file, reading it yourself is cheaper;
delegate when the work would pull many files or long output into your context, or when you want the worker's own
judgement, quota or media.

1. Call `fleet_ask` with the backend, the prompt, `cwd` and any options. It returns a `runId` and a `wait` command
   at once.
2. Start that `wait` command in a **background** shell and act on the notice (a short job in a subagent can run it
   in the foreground). Don't poll `fleet_status` in a loop. `wait` exits 1 if any run isn't `done`; the output
   still holds every run's status, error and answer.
3. The wait output has the answer (its last 6000 chars). Call `fleet_run` only for a longer answer or files. Use `fleet_transcript` only when
   you need to see what the worker did.

To redirect a running job, call `fleet_interrupt` and ask again (codex, grok and vibe: `resume`). `fleet_steer` works
only on delegate runs.

## Report honestly

- `denied`: the worker was refused and **did nothing**. agy and grok both exit 0 in that case (grok stops with
  `cancelled`); the runner catches it. Don't retry unchanged: keep the prompt to reading files, or move the job
  to codex. For api, `denied` means the key was rejected.
- `empty` (api): the model returned no answer; its reasoning is saved separately. `rate_limited` and `daily_limit`
  (api): say so, and never switch to a paid model to get around them.
- `failed`, `lost` or `interrupted`: say so, with the error. An empty answer is a failure, not a result.
- `limit`: quota or balance is exhausted; report it without retrying or substituting a paid model. agy limits carry
  `nextAt`, the UTC time its quota resets: give it, and retry only after it.
- `plan_only` (agy): it sent a plan, a question or a request to approve instead of the answer. Its reply is in
  the answer for you to read, but it is not the answer. Ask again with the plan folded into the prompt, or say so.
- A codex `done` can still mean "I couldn't do it". Read the answer, and for edits check `git status` and the diff
  yourself before calling it done.
- Say which backend and model answered (for api, the model that actually answered, and the cost). Keep an answer
  apart from verification you ran yourself.
