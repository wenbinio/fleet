# Antigravity CLI (`agy`)

Google's Antigravity CLI, one binary. Installed under `%LOCALAPPDATA%\agy\bin\agy.exe` and usually on PATH.
Tested here on 1.4.2 (2026-10-18); prompt transport, quota and plan-mode handling checked on 1.5.19 (2026-11-28).
It updates itself: `agy --version` can change between two calls, and `node install.mjs --plan` shows the version it
found. There is one binary on this PC; fleet resolves it from PATH (or `tools.agy` in config.json).

## Use it for

Read-only work Gemini is good at: watching or auditing material, bulk image audits with Flash, lore and
consistency checks, second opinions. Not for writing code (that goes to Codex), and not for image or audio
generation.

## Headless recipe

```bash
agy -p "<prompt>" --mode plan --model gemini-4-hydrogen --add-dir <dir> \
    --output-format json --print-timeout 600s
```

Or use `bin/agy-run`, which does the checks below for you, and `bin/agy-fan` to run several at once.
`agy-run` exits 0 with an answer, 1 on an error, 3 when agy denied a tool, 4 when the quota is used up (stderr
`quota: <message> (resets at <UTC ISO time>)`) and 6 when agy sent a plan or a question instead of the answer
(stderr `plan: …`; the reply is still on stdout). `--min-chars N` also counts a shorter reply as 6.

### Long prompts go on stdin

Windows caps a command line at 32,767 characters, so a ~150 KB prompt passed to `-p` fails with
`spawn ENAMETOOLONG` before agy starts. agy ignores stdin in text mode (`-p -` is the prompt "-"); it reads it only
as stream-json:

```bash
agy --input-format stream-json --output-format stream-json --mode plan --model gemini-4-neon-high --add-dir <dir>
# stdin, one line: {"event":"user","message":{"content":"<the whole prompt>"}}
```

The output is a stream of events ending in `{"event":"result","result":{…}}`, whose `result` has the same fields
as `--output-format json` (including `structured_output` with `--json-schema`). `agy-run` switches to this for
prompts over 16,000 characters (`--stdin` forces it); a 153 KB prompt answered correctly this way on 1.5.19.

- `--mode plan` is read-only. Asked to write a file, it only drafts a plan.
- `agy models` lists the model ids your plan can use. On this PC (agy 1.5.9, 2026-11-16): `gemini-4-hydrogen-low|medium|high|xhigh`,
  `gemini-4-argon-low|medium|high`, `gemini-3.8-flash-low|medium|high`, `claude-opus-5-5-*`, `claude-sonnet-5-5-*`,
  `gpt-oss-120b-medium`. Google's docs also name `gemini-4-carbon` (Ultra only). `claude-sonnet-4-6`,
  `claude-opus-4-6-thinking` and `gpt-oss-120b-medium` go away on 2026-11-18.
- `gemini-4-hydrogen` (fleet's default) is accepted although `agy models` lists only the suffixed ids: on
  2026-11-16 both `gemini-4-hydrogen` and `gemini-4-hydrogen-high` answered a one-line prompt in about 6 s.
- Thinking level: append it to the id (`gemini-4-hydrogen-xhigh`) or pass `--effort low|medium|high|xhigh`
  (agy 1.2.11 or later). Hydrogen defaults to high. fleet passes the model id through as written, so use the
  suffix form: `fleet:ask agy` with model `gemini-4-argon` or `gemini-4-hydrogen-xhigh`.
- Argon works through agy (no longer a dead end). Tested 2026-10-31 on a one-line question: Low 11 s, High 115 s;
  Medium is listed but not run, and its quota is unmeasured. Use it only when Lok asks for Argon.
- `--output-format json` returns `{conversation_id, status, response, usage, …}`; add `--json-schema '<schema>'`
  and the answer also comes back as `structured_output`.
- It reads images (`.webp`, `.png`) from an added folder, and it loads a repo's `AGENTS.md` as rules.
- `agy update` downloads about 190 MB and swaps it in; give it a few minutes. A second call while one runs says
  "update already in progress".

## Traps (all found the hard way)

1. **Exit code 0 doesn't mean success.** Headless mode can't ask for permission, so it quietly denies the tool,
   prints `jetski: no output produced … auto-denied` on stderr and returns an empty `response` with
   `denied_actions` filled in — with exit 0. Treat empty output, that stderr line or any `denied_actions` as a
   failure. `agy-run` exits 3 for this.
2. **Gemini Flash reaches for the shell to read files**, even though `read_file(**)` is allowed in
   `~/.gemini/antigravity-cli/settings.json`. Start every prompt with
   `Use only your file-reading tool to open files. Never run shell or terminal commands.` (`agy-run` does).
   Claude models in agy don't need it. Don't use `--dangerously-skip-permissions`.
3. **`--mode plan` is Antigravity's plan workflow.** Left to itself it may research, write an
   `implementation_plan.md` artifact and end with "approve the plan and I will output…", exit 0 and status SUCCESS.
   `agy-run`'s preamble now also says "Give your complete answer in this reply: do not write an implementation
   plan, ask for approval or ask questions first", and `agy-run` exits 6 (`plan_only` in fleet) when a reply links
   `implementation_plan.md`, asks for approval, or (when short) asks whether to proceed. A reply with filled
   `structured_output` is never flagged. Real capture: `test/fixtures/agy-real/plan-question.stdout.json`.
4. **Quota exhaustion exits 3, like nothing else.** agy prints
   `error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h23m0s.`
   and an `AGY_ERROR` line (`RESOURCE_EXHAUSTED`, 429) on stderr, with status ERROR and empty output. `agy-run`
   turns it into exit 4 with the reset time; fleet reports `limit` with `nextAt`. All Gemini models share one
   5-hour and one weekly quota (Claude and GPT models in agy have their own); `agy -p "/usage" --output-format json`
   shows both without spending any.
5. **One login for the whole machine.** Parallel jobs work fine (six at once tested), but they share one quota,
   and you can't pool accounts.

## Plugin

The `fleet` plugin (`plugins/fleet`) runs agy through `agy-run`: `fleet:ask agy …`, `fleet:fan` (up to 4 agy jobs at
once, mixed models and backends), and the `fleet_*` run history. agy is plan-mode only there; a denial is reported
as `denied`, never as an answer. The raw output shapes are in [docs/agy-output.md](../agy-output.md).
