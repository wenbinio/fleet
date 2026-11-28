import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadToolkit } from "./runtime.mjs";
import { supportsEffort } from "../../core/lib/effort.mjs";
import { loadConfig, userHome } from "../../core/lib/toolkit.mjs";
import { localProvider } from "../../core/lib/local.mjs";
import { IMAGE_OPTIONS, validateImageOptions } from "../../core/lib/image-api.mjs";

export function finalText(event) {
  const value = event.text ?? event.content ?? (typeof event.message === "string" ? event.message : event.message?.content) ?? (typeof event.data === "string" ? event.data : event.data?.text ?? event.data?.content) ?? event.output ?? event.answer ?? event.result;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(part => typeof part === "string" ? part : part.text ?? "").join("");
  return "";
}
const runner = (repo, backend, args) => ({ exe: process.execPath, args: [path.join(repo, "lib", "runners.mjs"), `${backend}-run`, ...args] });
const prompt = directory => path.join(directory, "prompt.txt");
const dirs = run => (run.addDirs ?? []).flatMap(dir => ["--add-dir", dir]);
const textTranscript = (run, { directory }) => ({ format: "text", directory });
const jsonResult = stdout => {
  const data = JSON.parse(stdout);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("invalid runner result");
  return data;
};
export const LIVE_STATUSES = new Set(["running", "waiting_for_lok"]);
export const ADVISOR_NOTICE = "A Google check is waiting in a Chrome window for Lok";
function artifactFiles(root, accept) {
  const files = [];
  if (!fs.existsSync(root)) return files;
  const walk = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      // Do not follow links out of the run's artifact tree.
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && accept(file)) files.push({ path: file, bytes: fs.statSync(file).size });
    }
  };
  walk(root);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
function copyArtifacts(files, root, outDir) {
  const result = [...files];
  if (!outDir) return result;
  for (const file of files) {
    const destination = path.join(outDir, path.relative(root, file.path));
    if (path.resolve(destination) === path.resolve(file.path)) continue;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    // An existing asset in the chosen output directory must not be overwritten.
    fs.copyFileSync(file.path, destination, fs.constants.COPYFILE_EXCL);
    result.push({ path: destination, bytes: fs.statSync(destination).size });
  }
  return result;
}
const imageFile = file => /\.(png|webp|jpe?g)$/i.test(file);
const readText = file => { try { return fs.readFileSync(file, "utf8"); } catch (error) { if (error.code === "ENOENT") return ""; throw error; } };
function imageAnswer(log) {
  let answer;
  for (const line of log.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line), item = event.item ?? event;
      if (item.type === "agent_message" && typeof item.text === "string") answer = item.text;
    } catch { /* Mixed logs may contain plain text or incomplete JSON lines. */ }
  }
  return answer ?? log.slice(-3000);
}
function threadId(log) {
  for (const line of log.split(/\r?\n/)) {
    let event; try { event = JSON.parse(line); } catch { continue; /* Mixed logs may contain plain text or incomplete JSON lines. */ }
    if (event?.type === "thread.started") return typeof event.thread_id === "string" && /^[\w-]+$/.test(event.thread_id) ? event.thread_id : undefined;
  }
}
// Codex's built-in image_gen saves to $CODEX_HOME/generated_images/<thread>/ and the model
// may skip copying it into the workspace; pull that run's images into <run>/generated/.
function importGenerated(directory, env, produced) {
  const id = threadId(readText(path.join(directory, "log.txt")));
  if (!id) return;
  const source = path.join(env.CODEX_HOME || path.join(userHome(env), ".codex"), "generated_images", id);
  try { if (!fs.lstatSync(source).isDirectory()) return; } catch (error) { if (error.code === "ENOENT") return; throw error; }
  const seen = [...produced];
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    // Only plain files: links never lead out of the thread folder.
    if (!entry.isFile() || !imageFile(entry.name)) continue;
    const from = path.join(source, entry.name), bytes = fs.readFileSync(from), destination = path.join(directory, "generated", entry.name);
    // An existing destination (e.g. from the before snapshot) is never overwritten.
    if (fs.existsSync(destination) || seen.some(file => file.bytes === bytes.length && fs.readFileSync(file.path).equals(bytes))) continue;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, bytes, { flag: "wx" });
    seen.push({ path: destination, bytes: bytes.length });
  }
}
const artifactTranscript = (run, context) => ({ ...textTranscript(run, context), details: { files: run.files ?? [] } });
function sessionResume(opts, resumed, existing, backend, field) {
  if (!opts.resume) return;
  if (resumed?.kind !== "ask" || resumed.backend !== backend || !resumed[field]) throw new Error(`resume must name an earlier ${backend} ask run with a saved session`);
  if (existing.some(r => r.backend === backend && r[field] === resumed[field] && LIVE_STATUSES.has(r.status))) throw new Error(`that ${backend === "codex" ? "Codex" : backend} session is still running; wait before resuming`);
}

// All backend-specific defaults, option rules, invocation, parsing and transcript
// handling live here. The store and detached worker only manage job lifecycle.
export const ADAPTERS = {
  codex: {
    defaults: { model: "astra", effort: "high" },
    allowed: ["cwd", "model", "readOnly", "addDirs", "resume"],
    required: ["cwd"],
    resume: (opts, resumed, existing) => sessionResume(opts, resumed, existing, "codex", "codexId"),
    prepare: (opts, { runId, resumed }) => ({ codexId: resumed?.codexId ?? runId }),
    command(run, { directory, repo }) {
      return runner(repo, "codex", [run.codexId, prompt(directory), "--model", run.model, "--cwd", run.cwd, "--effort", run.effort, ...(run.readOnly ? ["--read-only"] : []), ...dirs(run), ...(run.resume ? ["--resume", "last"] : [])]);
    },
    line(text, state, run) {
      const escaped = run.codexId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = text.match(new RegExp(`^\\[${escaped}\\] round (\\d+) exit (-?\\d+), session (.+)$`));
      if (match) state.summary = { codexRound: Number(match[1]), session: match[3].trim() };
    },
    parse({ state, run, toolkit, env, exitCode, interrupted }) {
      const metadata = state.summary ?? {};
      let answer = "";
      if (state.summary) {
        const root = path.join(toolkit.loadConfig(env).runsDir, "codex", run.codexId);
        metadata.eventsPath = path.join(root, `r${metadata.codexRound}.events.jsonl`);
        try { answer = fs.readFileSync(path.join(root, `r${metadata.codexRound}.last.txt`), "utf8"); }
        catch (error) { if (!exitCode && !interrupted) throw new Error(`cannot read Codex final answer: ${error.message}`); }
      }
      return { answer, metadata };
    },
    async transcript(run, { env }) {
      if (run.eventsPath) return { format: "events", file: run.eventsPath };
      const { toolkit } = await loadToolkit({ env });
      const root = path.join(toolkit.loadConfig(env).runsDir, "codex", run.codexId);
      try {
        const rounds = fs.readdirSync(root).filter(n => /^r\d+\.events\.jsonl$/.test(n)).sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
        return { format: "events", file: rounds[0] ? path.join(root, rounds[0]) : null };
      } catch (error) { if (error.code === "ENOENT") return { format: "events", file: null }; throw error; }
    },
  },
  agy: {
    defaults: { model: "gemini-4-hydrogen" },
    allowed: ["cwd", "model", "addDirs", "jsonSchema", "noPreamble", "minChars"], maxLive: 4, deniedCodes: [3],
    outputFile: "answer.txt",
    validate(opts) { if (opts.minChars !== undefined && (!Number.isSafeInteger(opts.minChars) || opts.minChars < 1)) throw new Error("minChars must be a positive integer"); },
    command: (run, { directory, repo }) => runner(repo, "agy", [prompt(directory), "--model", run.model, ...(run.cwd ? ["--add-dir", run.cwd] : []), ...dirs(run), ...(run.jsonSchema ? ["--json-schema", run.jsonSchema] : []), ...(run.minChars ? ["--min-chars", String(run.minChars)] : []), ...(run.noPreamble ? ["--no-preamble"] : [])]),
    parse: ({ directory, exitCode, stderr }) => {
      const answer = fs.readFileSync(path.join(directory, "answer.txt"), "utf8"), note = stderr.split(/\r?\n/).find(line => /^(?:quota|plan): /.test(line)) ?? stderr.trim();
      // agy-run exit 4 prints "quota: <message> (resets at <ISO>)"; callers schedule a retry from nextAt.
      if (exitCode === 4) {
        const nextAt = /\(resets at (\d{4}-\d\d-\d\dT[\d:.]+Z)\)/.exec(note)?.[1];
        return { answer: "", status: "limit", error: note, metadata: nextAt ? { nextAt } : {} };
      }
      // Exit 6: a plan or a question instead of the answer. The reply stays in answer.txt for inspection.
      if (exitCode === 6) return { answer, status: "plan_only", error: note };
      return { answer };
    },
    transcript: textTranscript,
  },
  deepseek: {
    defaults: { model: "deepseek-flash" },
    allowed: ["cwd", "model"], required: ["cwd"], outputFile: "events.jsonl",
    validate(opts) { if (opts.model !== undefined && !["deepseek-flash", "deepseek-v4-pro"].includes(opts.model)) throw new Error("invalid deepseek model"); },
    command: (run, { directory, repo }) => ({ exe: "powershell", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(repo, "bin", "dsh-run.ps1"), "-Task", prompt(directory), "-Cwd", run.cwd, "-Model", run.model] }),
    line(text, state) {
      try {
        const event = JSON.parse(text);
        const session = event.session_id ?? event.sessionId ?? (typeof event.session === "string" ? event.session : event.session?.id) ?? event.data?.session_id ?? event.data?.sessionId ?? event.data?.session?.id;
        if (typeof session === "string") state.session = session;
        if (event.type === "final" || event.event === "final") {
          const text = finalText(event);
          if (text) (state.answers ??= []).push(text);
        }
      } catch { /* Raw events are retained even if a line cannot be parsed. */ }
    },
    parse: ({ state }) => ({ answer: (state.answers ?? []).join("\n"), metadata: state.session ? { session: state.session } : {} }),
    transcript: (run, { directory }) => ({ format: "events", file: path.join(directory, "events.jsonl") }),
  },
  grok: {
    defaults: { model: "grok-4.7" },
    allowed: ["cwd", "model", "resume"], maxLive: 4, deniedCodes: [3], json: true,
    resume: (opts, resumed, existing) => sessionResume(opts, resumed, existing, "grok", "session"),
    prepare: (opts, { resumed }) => resumed ? { resumeSession: resumed.session, session: resumed.session } : {},
    command: (run, { directory, repo }) => runner(repo, "grok", [prompt(directory), "--json", "--cwd", run.cwd ?? directory, "--model", run.model, ...(run.effort ? ["--effort", run.effort] : []), ...(run.resumeSession ? ["--resume", run.resumeSession] : [])]),
    parse({ stdout, stderr, exitCode }) {
      if (exitCode === 4) return { answer: "", status: "limit", error: stderr };
      if (exitCode !== 0 && exitCode !== 3) return { answer: "" };
      const data = jsonResult(stdout);
      return { answer: exitCode === 3 ? "" : data.answer ?? "", metadata: { session: data.sessionId, stopReason: data.stopReason, usage: data.usage } };
    },
    transcript: (run, context) => ({ ...textTranscript(run, context), details: { stopReason: run.stopReason, usage: run.usage } }),
  },
  vibe: {
    defaults: { model: "zai-glm-5-3-flash" },
    allowed: ["cwd", "model", "readOnly", "resume", "maxTurns", "timeout"], required: ["cwd"], maxLive: 4, json: true,
    resume: (opts, resumed, existing) => sessionResume(opts, resumed, existing, "vibe", "session"),
    prepare: (opts, { resumed }) => resumed ? { resumeSession: resumed.session, session: resumed.session, model: resumed.model } : {},
    validate(opts) {
      if (opts.maxTurns !== undefined && (!Number.isInteger(opts.maxTurns) || opts.maxTurns < 1 || opts.maxTurns > 200)) throw new Error("maxTurns must be an integer between 1 and 200");
      if (opts.timeout !== undefined && (!Number.isFinite(opts.timeout) || opts.timeout <= 0)) throw new Error("timeout must be positive seconds");
    },
    command: (run, { directory, repo }) => runner(repo, "vibe", [prompt(directory), "--json", "--cwd", run.cwd, "--events", path.join(directory, "events.jsonl"), ...(run.model && !run.resumeSession ? ["--model", run.model] : []), ...(run.readOnly ? ["--read-only"] : []), ...(run.maxTurns !== undefined ? ["--max-turns", String(run.maxTurns)] : []), ...(run.timeout !== undefined ? ["--timeout", String(run.timeout)] : []), ...(run.resumeSession ? ["--resume", run.resumeSession] : [])]),
    parse({ stdout, exitCode, run }) {
      if (!stdout.trim()) return { answer: "", status: "failed" };
      const data = jsonResult(stdout);
      if (!["done", "empty", "failed", "signed_out", "rate_limited"].includes(data.outcome)) throw new Error("invalid vibe outcome");
      return { answer: data.answer ?? "", status: ["done", "empty"].includes(data.outcome) && exitCode !== 0 ? "failed" : data.outcome, error: data.error, metadata: { session: data.sessionId, model: data.model ?? run?.model, usage: data.usage, costUsd: data.costUsd, steps: data.steps, denials: data.denials } };
    },
    transcript: (run, { directory }) => ({ format: "events", file: path.join(directory, "events.jsonl"), details: { denials: run.denials, usage: run.usage } }),
  },
  api: {
    defaults: {}, allowed: ["provider", "model", "maxTokens", "maxCostUsd", "system", "responseFormat"], maxLive: 8, json: true,
    async prepare(opts, { repo, env, platform }) {
      const api = await import(pathToFileURL(path.join(repo, "lib", "api.mjs")).href);
      const service = api.provider(opts.provider, { env, platform });
      if (service.local) throw new Error("use backend local for the local provider");
      const rule = api.modelRules(opts.model, opts.maxCostUsd, service);
      return { provider: service.name, model: rule.model, requestedModel: rule.model, free: rule.free };
    },
    command: (run, { directory, repo }) => runner(repo, "api", [prompt(directory), "--json", "--provider", run.provider, "--model", run.requestedModel ?? run.model, ...(run.effort !== undefined ? ["--effort", run.effort] : []), ...(run.maxTokens !== undefined ? ["--max-tokens", String(run.maxTokens)] : []), ...(run.maxCostUsd !== undefined ? ["--max-cost", String(run.maxCostUsd)] : []), ...(run.system ? ["--system", run.system] : []), ...(run.responseFormat ? ["--response-format", run.responseFormat] : [])]),
    parse({ stdout, exitCode }) {
      if (!stdout.trim()) return { answer: "", status: exitCode === 3 ? "denied" : "failed" };
      const data = jsonResult(stdout);
      if (!["done", "failed", "denied", "empty", "rate_limited", "daily_limit", "limit"].includes(data.outcome)) throw new Error("invalid API outcome");
      const metadata = Object.fromEntries(["model", "requestedModel", "provider", "free", "costUsd", "overCap", "usage"].filter(key => data[key] !== undefined).map(key => [key, data[key]]));
      return { answer: data.answer ?? "", reasoning: data.reasoning ?? "", status: data.outcome === "done" && exitCode !== 0 ? "failed" : data.outcome, error: data.error, metadata };
    },
    transcript: (run, context) => ({ ...textTranscript(run, context), reasoning: true, details: { requestedModel: run.requestedModel, model: run.model, provider: run.provider, free: run.free, usage: run.usage, costUsd: run.costUsd } }),
    row: run => ({ requestedModel: run.requestedModel, provider: run.provider, free: run.free, costUsd: run.costUsd ?? 0 }),
    spend: run => Number.isFinite(run.costUsd) && run.costUsd > 0 ? run.costUsd : 0,
  },
  image: {
    defaults: { model: "sol", effort: "high" }, allowed: ["model", "images", "outDir", "provider", "maxCostUsd", ...IMAGE_OPTIONS], maxLive: 2,
    validate(opts) {
      if (opts.provider === 'openrouter') validateImageOptions(opts);
      else {
        if (opts.provider !== undefined) throw new Error('image provider must be openrouter, or omitted for Codex');
        for (const key of ['maxCostUsd', ...IMAGE_OPTIONS]) if (opts[key] !== undefined) throw new Error(`${key} requires image provider openrouter`);
      }
    },
    prepare: opts => opts.provider === 'openrouter' ? { effort: undefined, n: opts.n ?? 1 } : undefined,
    before({ directory, state, run }) { if (run.provider !== 'openrouter') state.beforeFiles = new Set(artifactFiles(directory, imageFile).map(file => file.path)); },
    command(run, { directory, repo }) {
      if (run.provider === 'openrouter') return runner(repo, 'image-api', [prompt(directory), '--model', run.model, '--max-cost', String(run.maxCostUsd),
        ...IMAGE_OPTIONS.filter(key => run[key] !== undefined).flatMap(key => [`--${key.replaceAll('_', '-')}`, String(run[key])]), ...(run.images ?? []).flatMap(file => ['--image', file]), ...(run.outDir ? ['--out-dir', run.outDir] : [])]);
      return { exe: process.execPath, args: [path.join(repo, "lib", "runners.mjs"), "codex-image", directory, ...(run.images ?? []), "--model", run.model, "--effort", run.effort] };
    },
    parse({ directory, run, state, env, exitCode, interrupted, stdout }) {
      if (run.provider === 'openrouter') {
        if (!stdout.trim()) return { answer: '', status: 'failed', error: 'image runner returned no result' };
        const data = jsonResult(stdout);
        if (!['done', 'failed', 'denied', 'limit', 'rate_limited'].includes(data.outcome)) throw new Error('invalid image outcome');
        const metadata = Object.fromEntries(['files', 'costUsd', 'estimateUsd', 'estimate', 'overCap', 'model', 'providerSlug', 'n'].filter(key => data[key] !== undefined).map(key => [key, data[key]]));
        return { answer: JSON.stringify({ files: data.files ?? [] }), metadata, status: data.outcome === 'done' && exitCode !== 0 ? 'failed' : data.outcome, error: data.error };
      }
      const fresh = () => artifactFiles(directory, imageFile).filter(file => !state.beforeFiles.has(file.path));
      importGenerated(directory, env, fresh());
      const produced = fresh();
      const files = !exitCode && !interrupted ? copyArtifacts(produced, directory, run.outDir) : produced;
      return { answer: imageAnswer(readText(path.join(directory, "log.txt"))), metadata: { files }, status: !exitCode && produced.length ? "done" : "failed", ...(!produced.length ? { error: "no images produced" } : {}) };
    },
    transcript: artifactTranscript,
    row: run => run.provider === 'openrouter' ? { provider: run.provider, providerSlug: run.providerSlug, costUsd: run.costUsd ?? 0, estimateUsd: run.estimateUsd } : {},
    spend: run => run.provider === 'openrouter' ? ADAPTERS.api.spend(run) : 0,
  },
  advisor: {
    defaults: { model: "argon", effort: "high" }, allowed: ["files", "lokAsked"], maxLive: 2,
    validate(opts) { if (opts.lokAsked !== true) throw new Error("advisor runs only when Lok asks for Argon"); },
    command: (run, { directory, repo }) => ({ exe: process.execPath, args: [path.join(repo, "..", "backends", "advisor", "advisor.mjs"), "ask", prompt(directory), ...(run.files?.length ? ["--files", ...run.files] : []), "--thinking", (run.effort ?? "high").replace(/^./, letter => letter.toUpperCase()), "--out", path.join(directory, "answer.md")] }),
    stderrLine(line) {
      const start = line.indexOf("{");
      if (start < 0) return;
      let event; try { event = JSON.parse(line.slice(start)); } catch { return; }
      if (Object.hasOwn(event, "waitingForLok") && event.waitingForLok) return { status: "waiting_for_lok", notice: ADVISOR_NOTICE };
      if (event.challenge === "cleared") return { status: "running", notice: undefined };
    },
    parse: ({ directory }) => ({ answer: readText(path.join(directory, "answer.md")) }),
    transcript: textTranscript,
  },
  chatgpt: {
    defaults: { model: "strongest", timeout: 1800 }, allowed: ["files", "model", "timeout", "keepChat"], maxLive: 1, json: true,
    validate(opts) { if (opts.keepChat !== undefined && typeof opts.keepChat !== "boolean") throw new Error("keepChat must be a boolean"); if (opts.timeout !== undefined && (!Number.isFinite(opts.timeout) || opts.timeout <= 0)) throw new Error("timeout must be positive seconds"); },
    command: (run, { directory, repo }) => ({ exe: process.execPath, args: [path.join(repo, "lib", "webchat", "chatgpt.mjs"), "ask", prompt(directory), ...(run.files?.length ? ["--files", ...run.files] : []), "--model", run.model, ...(run.timeout !== undefined ? ["--timeout", String(run.timeout)] : []), ...(run.keepChat ? ["--keep-chat"] : []), "--out", path.join(directory, "answer.md")] }),
    stderrLine(line) {
      const change = ADAPTERS.advisor.stderrLine(line);
      return change?.status === "waiting_for_lok" ? { ...change, notice: "A ChatGPT human verification check is waiting in a Chrome window for Lok" } : change;
    },
    parse({ stdout, directory, run, exitCode }) {
      if (!stdout.trim()) return { answer: "", status: "failed" };
      const data = jsonResult(stdout);
      if (!["done", "failed", "signed_out", "limit", "paced"].includes(data.outcome)) throw new Error("invalid ChatGPT web outcome");
      return {
        answer: readText(path.join(directory, "answer.md")),
        status: data.outcome === "done" && exitCode !== 0 ? "failed" : data.outcome,
        error: data.notice,
        metadata: { model: data.model ?? run.model, ...Object.fromEntries(["notice", "nextAt", "note"].filter(key => data[key] !== undefined).map(key => [key, data[key]])) },
      };
    },
    transcript: (run, context) => ({ ...textTranscript(run, context), details: { notice: run.notice, nextAt: run.nextAt, note: run.note } }),
  },
  sound: {
    defaults: { engine: "sao", takes: 1, music: false }, allowed: ["engine", "seconds", "takes", "seed", "music", "outDir"], maxLive: 1,
    validate(opts) {
      if (opts.engine !== undefined && !["sao", "moss"].includes(opts.engine)) throw new Error("engine must be sao or moss");
      if (typeof opts.seconds !== "number" || !Number.isFinite(opts.seconds) || opts.seconds < 0.5 || opts.seconds > 47) throw new Error("seconds must be between 0.5 and 47");
      if (opts.takes !== undefined && (!Number.isInteger(opts.takes) || opts.takes < 1 || opts.takes > 5)) throw new Error("takes must be between 1 and 5");
      if (opts.seed !== undefined && !Number.isSafeInteger(opts.seed)) throw new Error("seed must be an integer");
      if (opts.music !== undefined && typeof opts.music !== "boolean") throw new Error("music must be a boolean");
      if (opts.engine === "moss" && opts.music) throw new Error("moss does not support music");
    },
    prepare: opts => ({ model: opts.engine ?? "sao" }),
    async before({ run, directory, repo, toolkit, env, state, platform }) {
      const media = await import(pathToFileURL(path.join(repo, "lib", "media.mjs")).href);
      state.tools = media.soundTools(toolkit.loadConfig(env), { platform });
      if (!state.tools[run.engine]) throw new Error(`${run.engine} sound tools are missing; run node setup.mjs`);
      state.cues = Array.from({ length: run.takes }, (_, i) => ({ key: `take-${i + 1}`, prompt: readText(prompt(directory)), seconds: run.seconds, seed: (run.seed ?? 1) + i, steps: 100, music: run.music }));
      fs.writeFileSync(path.join(directory, "cues.json"), JSON.stringify(state.cues, null, 2) + "\n");
    },
    command(run, { directory, state }) {
      const { tools, cues } = state, raw = path.join(directory, "raw"), norm = path.join(directory, "norm"), web = path.join(directory, "web"), cueFile = path.join(directory, "cues.json");
      return run.engine === "moss" ? [
        { exe: tools.mossPython, args: [tools.mossGen, cueFile, raw] },
        { exe: tools.mossPython, args: [tools.peakNorm, raw, norm] },
        { exe: tools.saoPython, args: [tools.finish, norm, web] },
      ] : [
        { exe: tools.saoPython, args: [tools.gen, cueFile, raw] },
        { exe: tools.saoPython, args: [tools.finish, raw, web, ...(run.music ? ["--music", cues.map(cue => cue.key).join(",")] : [])] },
      ];
    },
    parse({ run, directory, exitCode, interrupted }) {
      const web = path.join(directory, "web"), produced = artifactFiles(web, file => /\.(ogg|m4a)$/i.test(file) || path.basename(file) === "sounds.json");
      const hasAudio = produced.some(file => /\.(ogg|m4a)$/i.test(file.path));
      const files = !exitCode && !interrupted && hasAudio ? copyArtifacts(produced, web, run.outDir) : produced;
      return { answer: files.map(file => file.path).join("\n"), metadata: { files }, status: !exitCode && hasAudio ? "done" : "failed", ...(!hasAudio ? { error: "no output files produced" } : {}) };
    },
    transcript: artifactTranscript,
  },
};
ADAPTERS.local = {
  ...ADAPTERS.api, defaults: { timeout: 1200, phase: "starting-server" }, allowed: ["provider", "model", "maxTokens", "system", "responseFormat", "timeout"], maxLive: 1,
  validate(opts) { if (opts.timeout !== undefined && (!Number.isFinite(opts.timeout) || opts.timeout <= 0)) throw new Error("timeout must be positive seconds"); },
  prepare(opts, { env, platform }) {
    const config = loadConfig(env), service = localProvider(config, opts.provider, { env, platform });
    const model = opts.model ?? (opts.provider === undefined || opts.provider === (config.local?.provider ?? "local") ? config.local?.default : undefined) ?? service.model;
    if (!model) throw new Error("local.default is not configured; choose an installed model");
    return { model, requestedModel: model, provider: service.name, free: false };
  },
  command(run, context) { const command = ADAPTERS.api.command(run, context); command.args.push("--local"); if (run.timeout !== undefined) command.args.push("--timeout", String(run.timeout)); return command; },
  stderrLine(line, state, run) {
    try {
      const event = JSON.parse(line);
      if (["starting-server", "waiting-ready", "generating"].includes(event.fleetLocalPhase)) return { phase: event.fleetLocalPhase };
      if (typeof event.fleetLocalNote === "string") return { notes: [...(run.notes ?? []), event.fleetLocalNote] };
    } catch {}
  },
  spend: () => 0,
};
for (const [backend, adapter] of Object.entries(ADAPTERS)) if (supportsEffort(backend)) adapter.allowed.push("effort");
export const BACKENDS = Object.keys(ADAPTERS);
export const ASK_KEYS = [...new Set(["backend", "prompt", "promptFile", ...Object.values(ADAPTERS).flatMap(a => a.allowed)])];
export const TERMINAL_STATUSES = new Set(["done", "failed", "denied", "plan_only", "interrupted", "lost", "empty", "rate_limited", "daily_limit", "signed_out", "limit", "paced", "gpu_busy"]);
