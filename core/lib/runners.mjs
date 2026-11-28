import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLI, capture, isMain, loadConfig, resolveTool } from './toolkit.mjs';
import * as api from './api.mjs';
import { effortValues, validateEffort } from './effort.mjs';
import { localProvider, ensureLocalReady } from './local.mjs';
import { quotaLimited } from './quota.mjs';
import { generateImages, IMAGE_OPTIONS } from './image-api.mjs';

export const aliases = { astra: 'gpt-6-astra', sol: 'gpt-6.1-sol', luna: 'gpt-6-luna' };
const effortValue = value => validateEffort('codex', value);
const positive = (value, label) => { const n = Number(value); if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${label} must be a positive integer`); return n; };
export function codexArgs(opts, { cwd, last, session } = {}) {
  const mode = opts['read-only'] ? 'read-only' : 'workspace-write';
  const args = ['exec'];
  if (session) args.push('resume', session);
  args.push('--skip-git-repo-check', '--ignore-user-config', '-c', 'windows.sandbox="unelevated"', '--json', '-m', aliases[opts.model ?? 'astra'] ?? opts.model,
    '-c', `model_reasoning_effort=${JSON.stringify(effortValue(opts.effort ?? 'high'))}`);
  if (session) {
    args.push('-c', `sandbox_mode=${JSON.stringify(mode)}`);
    if (opts['add-dir']?.length) args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(opts['add-dir'].map(d => path.resolve(d)))}`);
  } else {
    args.push('-s', mode, '-C', cwd);
    for (const dir of opts['add-dir'] ?? []) args.push('--add-dir', path.resolve(dir));
  }
  if (last) args.push('-o', last);
  // Put '-' before the variadic images; prompts always arrive on stdin.
  args.push('-');
  for (const file of opts.image ?? []) args.push('-i', path.resolve(file));
  return args;
}
export async function codexRun(argv) {
  const opts = CLI(`codex-run <id> <prompt-file> [--cwd DIR] [--model astra|sol|luna|ID] [--effort ${effortValues('codex')}] [--add-dir DIR]... [--resume SESSION|last] [--image PNG]... [--read-only]`, argv,
    { values: ['cwd', 'model', 'effort', 'resume'], repeat: ['add-dir', 'image'], booleans: ['read-only'] });
  if (!opts) return 0;
  const [id, promptFile] = opts._;
  if (opts._.length !== 2 || !/^[\w.-]+$/.test(id) || id === '.' || id === '..') throw new Error('Provide a safe run id and a prompt file');
  const prompt = fs.readFileSync(promptFile, 'utf8'), cwd = path.resolve(opts.cwd || process.cwd());
  const dir = path.join(loadConfig().runsDir, 'codex', id);
  let session = opts.resume;
  if (session === 'last') {
    try { session = fs.readFileSync(path.join(dir, 'session.txt'), 'utf8').trim(); } catch { throw new Error(`No saved session for ${id}`); }
    if (!session) throw new Error(`No saved session for ${id}`);
  }
  // Reserve each round atomically so two invocations cannot overwrite one another.
  fs.mkdirSync(dir, { recursive: true });
  let round = 1, fd;
  for (;;) { try { fd = fs.openSync(path.join(dir, `r${round}.events.jsonl`), 'wx'); break; } catch (e) { if (e.code !== 'EEXIST') throw e; round++; } }
  const last = path.join(dir, `r${round}.last.txt`), err = path.join(dir, `r${round}.stderr.txt`);
  fs.writeFileSync(last, ''); fs.writeFileSync(err, '');
  let result;
  try {
    result = await capture(resolveTool('codex'), codexArgs(opts, { cwd, last, session }), { cwd, input: prompt, timeout: 24 * 60 * 60 * 1000,
      onStdout: s => fs.writeSync(fd, s), onStderr: s => fs.appendFileSync(err, s) });
  } catch (e) { result = { code: 1, stdout: '', stderr: e.message }; fs.appendFileSync(err, e.message + '\n'); }
  finally { fs.closeSync(fd); }
  const savedMessage = fs.readFileSync(last, 'utf8');
  let message = savedMessage;
  for (const line of result.stdout.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event.type === 'thread.started' && event.thread_id) session = event.thread_id;
      if (!savedMessage && event.type === 'item.completed' && event.item?.type === 'agent_message') message = event.item.text || '';
    } catch {}
  }
  if (session) fs.writeFileSync(path.join(dir, 'session.txt'), session + '\n');
  if (!fs.readFileSync(last, 'utf8') && message) fs.writeFileSync(last, message);
  console.log(`[${id}] round ${round} exit ${result.code}, session ${session || 'unknown'}`);
  if (message) console.log(message.slice(-3000));
  return result.code;
}
export async function codexImage(argv) {
  const opts = CLI('codex-image <dir> [ref.png ...] [--model sol] [--effort high]', argv, { values: ['model', 'effort'] });
  if (!opts) return 0;
  if (!opts._.length) throw new Error('Provide an image job directory containing prompt.txt');
  const dir = path.resolve(opts._[0]), prompt = fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8');
  const args = codexArgs({ ...opts, model: opts.model ?? 'sol', image: opts._.slice(1) }, { cwd: dir });
  const log = path.join(dir, 'log.txt'); fs.writeFileSync(log, '');
  let code = 1;
  try { ({ code } = await capture(resolveTool('codex'), args, { cwd: dir, input: prompt, timeout: 24 * 60 * 60 * 1000, onStdout: s => fs.appendFileSync(log, s), onStderr: s => fs.appendFileSync(log, s) })); }
  catch (e) { fs.appendFileSync(log, e.message + '\n'); }
  fs.appendFileSync(log, `\nexit ${code}\n`); return code;
}
// agy's --mode plan is Antigravity's plan workflow: left alone it may research, write implementation_plan.md and
// stop to ask for approval. The second sentence asks for the answer itself; planOnly() catches the cases it misses.
export const preamble = 'Use only your file-reading tool to open files. Never run shell or terminal commands. ' +
  'Give your complete answer in this reply: do not write an implementation plan, ask for approval or ask questions first.';
// agy-run exit codes: 0 answer, 1 error, 3 denied, 4 quota, 6 plan-only (a plan or question instead of the answer).
export const AGY_EXIT = { done: 0, failed: 1, denied: 3, limit: 4, plan_only: 6 };
// Windows caps a whole command line at 32,767 characters, so a long prompt goes to agy on stdin instead
// (agy reads stdin only with --input-format stream-json; text mode ignores it).
export const AGY_ARGV_PROMPT_MAX = 16_000;
export function agyCommand(prompt, opts = {}) {
  const timeout = positive(opts.timeout ?? 600, 'timeout');
  const text = opts['no-preamble'] ? prompt : `${preamble}\n\n${prompt}`;
  const stdin = Boolean(opts.stdin) || text.length > AGY_ARGV_PROMPT_MAX;
  const args = stdin ? ['--input-format', 'stream-json', '--output-format', 'stream-json'] : ['-p', text, '--output-format', 'json'];
  args.push('--mode', 'plan', '--print-timeout', `${timeout}s`);
  if (opts.model) args.push('--model', opts.model);
  if (opts['json-schema']) args.push('--json-schema', opts['json-schema']);
  for (const dir of opts['add-dir'] ?? []) args.push('--add-dir', path.resolve(dir));
  return { args, input: stdin ? JSON.stringify({ event: 'user', message: { content: text } }) + '\n' : '', timeout, stdin };
}
// --output-format json prints one object; stream-json prints events and ends with {"event":"result","result":{…}},
// whose result has the same shape as the json object.
export function agyData(stdout) {
  try { const data = JSON.parse(stdout); if (data && typeof data === 'object' && !Array.isArray(data)) return data; } catch {}
  let found;
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    try { const event = JSON.parse(line); if (event?.event === 'result' && event.result && typeof event.result === 'object') found = event.result; } catch {}
  }
  return found;
}
// "Resets in 4h23m0s" (a Go duration) → seconds.
export function agyResetSeconds(text) {
  const match = /\bResets in\s+((?:\d+(?:\.\d+)?(?:h|m(?!s)|s|ms))+)/i.exec(String(text ?? ''));
  if (!match) return null;
  let seconds = 0;
  for (const [, n, unit] of match[1].matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/gi)) seconds += Number(n) * { h: 3600, m: 60, s: 1, ms: 0.001 }[unit.toLowerCase()];
  return Math.round(seconds);
}
const agyQuota = text => quotaLimited(text) || /\bindividual quota reached\b/i.test(text);
const strongPlan = [
  [/implementation_plan\.md/i, 'links implementation_plan.md'],
  [/\b(?:once|if|when|after) you(?:'ve| have)? (?:approve|approved|give (?:the|your) go-ahead)\b/i, 'waits for approval'],
  [/\bapprove (?:the|this|my) (?:implementation )?plan\b[^.\n]{0,80}\bI(?:'ll| will)\b/i, 'asks to approve the plan'],
  [/\b(?:please|kindly) (?:approve|review and approve)\b/i, 'asks for approval'],
  [/\bplan for you to (?:approve|review)\b/i, 'asks for approval'],
  [/\bawaiting (?:your )?(?:approval|confirmation|go-ahead)\b/i, 'waits for approval'],
];
const weakPlan = [
  [/\b(?:shall|should|may) I (?:proceed|go ahead|continue|start|begin)\b/i, 'asks whether to proceed'],
  [/\bwould you like me to (?:proceed|go ahead|continue|start|begin|output|produce|write|draft|implement|execute)\b/i, 'asks whether to proceed'],
  [/\bwhat would you like (?:me )?to (?:build|change|do)\b/i, 'asks what to do'],
  [/\b(?:if|once) you confirm\b|\bplease confirm\b/i, 'waits for confirmation'],
];
// A reply that is a plan or a question instead of the answer. Approval requests come at the end, so only the
// last 1,200 characters are checked, and a closing "would you like me to…" offer counts only on a short reply
// or one that mentions its own (implementation) plan. minChars is the caller's own expectation of length.
export function planOnly(response, { minChars } = {}) {
  const text = String(response ?? '').trim(), tail = text.slice(-1200);
  const strong = strongPlan.find(([pattern], i) => pattern.test(i === 0 ? text : tail));
  if (strong) return strong[1];
  const weak = weakPlan.find(([pattern]) => pattern.test(tail));
  if (weak && (text.length < 1500 || /\b(?:implementation plan|my plan|plan (?:below|above))\b/i.test(text))) return weak[1];
  if (minChars && text.length < minChars) return `reply is ${text.length} characters, expected at least ${minChars}`;
  return null;
}
export function classifyAgy(result, schema = false, { now = Date.now(), minChars } = {}) {
  const data = agyData(result.stdout);
  const diagnostic = `${JSON.stringify(data?.error ?? '')}\n${result.stderr ?? ''}`;
  if (agyQuota(diagnostic)) {
    const message = (typeof data?.error === 'string' ? data.error : data?.error ? JSON.stringify(data.error) : String(result.stderr ?? '').split(/\r?\n/).find(line => line.trim()) ?? '').replace(/^error:\s*/i, '').trim();
    const seconds = agyResetSeconds(diagnostic), quota = { message, ...(seconds != null ? { resetsInSeconds: seconds, nextAt: new Date(now + seconds * 1000).toISOString() } : {}) };
    return { code: AGY_EXIT.limit, out: '', err: `quota: ${message}${quota.nextAt ? ` (resets at ${quota.nextAt})` : ''}\n`, quota };
  }
  if (data?.denied_actions?.length || /no output produced/i.test(result.stderr)) return { code: 3, out: '', err: `denied: ${data?.denied_actions?.map(a => a.display_name || a.action || String(a)).join(', ') || 'no output produced'}\n` };
  const structured = data?.structured_output;
  const hasStructured = structured != null && (typeof structured !== 'object' ? String(structured).trim().length > 0 : Object.keys(structured).length > 0);
  const response = typeof data?.response === 'string' ? data.response.trim() : '';
  if (result.code !== 0 || result.timedOut || data?.status !== 'SUCCESS' || data?.error || !(schema ? hasStructured : response || hasStructured)) {
    return { code: 1, out: '', err: `${result.timedOut ? 'agy timed out' : data?.error || result.stderr || 'agy failed: expected SUCCESS with non-empty output'}\n` };
  }
  const out = (schema || !response ? JSON.stringify(structured) : data.response).trimEnd() + '\n';
  // A filled structured_output is the requested structure, so only prose replies are checked for plans.
  const plan = hasStructured ? null : planOnly(response, { minChars });
  // The reply is kept on stdout so nothing is lost if the check is wrong; the exit code says it is not an answer.
  if (plan) return { code: AGY_EXIT.plan_only, out, err: `plan: agy replied with a plan or a question instead of the answer (${plan})\n`, plan };
  return { code: 0, out, err: '' };
}
export async function agyJob(prompt, opts = {}, { run = capture } = {}) {
  const command = agyCommand(prompt, opts);
  const minChars = opts['min-chars'] === undefined ? undefined : positive(opts['min-chars'], 'min-chars');
  try { return classifyAgy(await run(resolveTool('agy'), command.args, { input: command.input, timeout: command.timeout * 1000 }), Boolean(opts['json-schema']), { minChars }); }
  catch (e) { return { code: 1, out: '', err: e.message + '\n' }; }
}
export async function agyRun(argv, options = {}) {
  const opts = CLI('agy-run <prompt-file> [--model M] [--add-dir D]... [--json-schema S] [--timeout 600] [--min-chars N] [--stdin] [--no-preamble]', argv,
    { values: ['model', 'json-schema', 'timeout', 'min-chars'], repeat: ['add-dir'], booleans: ['no-preamble', 'stdin'] });
  if (!opts) return 0;
  if (opts._.length !== 1) throw new Error('Provide one prompt file');
  const result = await agyJob(fs.readFileSync(opts._[0], 'utf8'), opts, options);
  process.stdout.write(result.out); process.stderr.write(result.err); return result.code;
}
export const grokPreamble = "Read files only. Never edit files or run shell commands: this session can't, and trying ends the job.";
export function classifyGrok(result) {
  let data;
  try { data = JSON.parse(result.stdout); } catch {}
  const fail = error => ({ code: 1, out: '', err: String(error || 'grok failed') + '\n' });
  const diagnostic = `${data ? JSON.stringify({ message: data.message, error: data.error, http_status: data.http_status, status: data.status }) : result.stdout}\n${result.stderr}`;
  if ((result.code !== 0 || data?.type === "error" || data?.stopReason !== "end_turn") && quotaLimited(diagnostic)) return { code: 4, out: "", err: String(data?.message || result.stderr || result.stdout).trim() + "\n", json: { outcome: "limit", answer: "", error: String(data?.message || result.stderr || result.stdout).trim() } };
  if (result.timedOut) return fail('grok timed out');
  if (result.code !== 0 || data?.type === 'error') return fail(data?.message || result.stderr || `grok exit ${result.code}`);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return fail('grok failed: stdout is not JSON');
  const details = { answer: '', sessionId: data.sessionId ?? null, stopReason: data.stopReason ?? null, usage: data.usage ?? null };
  if (data.stopReason === 'cancelled') return { code: 3, out: '', err: 'denied: grok cancelled a tool call that needs approval (edit or shell); nothing was changed\n', json: details };
  if (data.stopReason !== 'end_turn') return fail(`stopped: ${data.stopReason}`);
  if (typeof data.text !== 'string' || !data.text.trim()) return fail('empty answer');
  return { code: 0, out: data.text.trimEnd() + '\n', err: '', json: { ...details, answer: data.text } };
}
export async function grokRun(argv, { env = process.env, run = capture, stdout = text => process.stdout.write(text), stderr = text => process.stderr.write(text), tempRoot = os.tmpdir() } = {}) {
  const opts = CLI('grok-run <prompt-file> [--model M] [--cwd DIR] [--effort E] [--resume SESSION] [--timeout 600] [--no-preamble] [--json]', argv,
    { values: ['model', 'cwd', 'effort', 'resume', 'timeout'], booleans: ['no-preamble', 'json'] });
  if (!opts) return 0;
  validateEffort('grok', opts.effort);
  if (opts._.length !== 1) throw new Error('Provide one prompt file');
  const cwd = path.resolve(opts.cwd ?? process.cwd()), source = path.resolve(opts._[0]);
  const timeout = positive(opts.timeout ?? 600, 'timeout');
  let temporary;
  try {
    let file = source;
    if (!opts['no-preamble']) {
      temporary = fs.mkdtempSync(path.join(tempRoot, 'toolkit-grok-'));
      file = path.join(temporary, 'prompt.txt');
      fs.writeFileSync(file, `${grokPreamble}\n\n${fs.readFileSync(source, 'utf8')}`);
    }
    const args = ['--prompt-file', file, '--output-format', 'json', '--no-auto-update', '--permission-mode', 'dontAsk', '--disallowed-tools', 'run_terminal_command,search_replace,write', '--cwd', cwd];
    for (const [key, flag] of [['model', '-m'], ['effort', '--effort'], ['resume', '-r']]) if (opts[key]) args.push(flag, opts[key]);
    let result;
    try { result = classifyGrok(await run(resolveTool('grok', { env }), args, { env, cwd, timeout: timeout * 1000, input: '' })); }
    catch (error) { result = { code: 1, out: '', err: error.message + '\n' }; }
    if (opts.json && result.json) stdout(JSON.stringify(result.json) + '\n');
    else if (!opts.json) stdout(result.out);
    stderr(result.err); return result.code;
  } finally { if (temporary) fs.rmSync(temporary, { recursive: true, force: true }); }
}
export const vibeProbeArgs = workdir => ['-p', 'x', '--model', '__fleet_list_models__', '--workdir', workdir, '--trust'];
export function vibeProbeDirectory() {
  const directory = path.join(os.tmpdir(), 'fleet-vibe-probe');
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}
export function parseVibeModelIds(text) {
  const line = String(text).match(/Available:\s*([^\r\n]+)/i)?.[1];
  return line ? [...new Set(line.split(',').map(id => id.trim()).filter(Boolean))] : [];
}
export function vibeArgs({ promptFile, cwd, model, readOnly, maxTurns = 40, timeout = 1200, resume, exportDir }) {
  return ['--prompt-file', promptFile, '--output', 'streaming', '--workdir', cwd, '--trust', '--output-dir', exportDir,
    '--max-turns', String(maxTurns), '--time-limit', String(timeout), ...(resume ? ['--resume', resume] : model ? ['--model', model] : []),
    ...(readOnly ? ['--enabled-tools', 'read_file', '--enabled-tools', 'grep'] : ['--agent', 'accept-edits'])];
}
const cleanVibeError = text => String(text ?? '').split(/\r?\n/).filter(line => !line.startsWith('Reading API keys from the system keyring')).join('\n').trim();
export function classifyVibe({ code, stdout = '', stderr = '', timedOut, exportData = {} }) {
  let answer = '', sessionId = exportData.session_id;
  const tools = [], denials = (exportData.warnings ?? []).map(w => w.message).filter(message => typeof message === 'string' && message.startsWith('Tool call denied'));
  for (const line of stdout.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      sessionId ??= event.sessionId;
      if (event.type === 'message' && event.role === 'assistant') answer = (event.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('');
      if (event.type === 'effect' && typeof event.title === 'string') tools.push(event.title);
    } catch { /* Preserve raw events even if a line is not JSON. */ }
  }
  const detail = cleanVibeError([stderr, exportData.error ? typeof exportData.error === 'string' ? exportData.error : JSON.stringify(exportData.error) : ''].join('\n'));
  let outcome = 'failed', error;
  if (timedOut) error = 'vibe runner timed out';
  else if (code === 0 && exportData.outcome === 'finished') outcome = answer.trim() ? 'done' : 'empty';
  else if (/missing\s+\w+_API_KEY|--setup|unauthenticated|unauthorized|authentication|not (?:logged|signed) in|invalid api key|\b401\b/i.test(detail)) { outcome = 'signed_out'; error = 'run yourself: vibe --setup'; }
  else if (/\b429\b|rate[ _-]?limit/i.test(detail)) { outcome = 'rate_limited'; error = detail; }
  else if (/Unknown model:/i.test(detail)) error = `unknown vibe model ${detail.match(/Unknown model:\s*(.*?)\.\s*Available:/i)?.[1] ?? 'unknown'}; available: ${parseVibeModelIds(detail).join(', ')}`;
  else if (exportData.outcome === 'turn_limit' || /turn_limit/.test(detail)) error = `stopped at the turn limit (${exportData.limits?.max_turns ?? exportData.steps ?? '?'} turns)`;
  else if (exportData.outcome === 'time_limit' || /time_limit|time limit/i.test(detail)) error = 'stopped at the time limit';
  else if (code !== 0 || (exportData.exit_code != null && exportData.exit_code !== 0) || (exportData.outcome && exportData.outcome !== 'finished') || exportData.error) error = detail || `vibe exited ${code}: ${exportData.outcome ?? 'error'}`;
  else outcome = answer.trim() ? 'done' : 'empty';
  return { outcome, answer, sessionId, usage: exportData.usage, costUsd: exportData.cost_usd, steps: exportData.steps, denials, tools, error };
}
export async function vibeRun(argv, { env = process.env, run = capture, stdout = text => process.stdout.write(text), stderr = text => process.stderr.write(text), tempRoot = os.tmpdir() } = {}) {
  const opts = CLI('vibe-run <prompt-file> [--cwd DIR] [--model ALIAS] [--read-only] [--max-turns 40] [--timeout 1200] [--resume SESSION] [--events FILE] [--json]', argv,
    { values: ['cwd', 'model', 'max-turns', 'timeout', 'resume', 'events'], booleans: ['read-only', 'json'] });
  if (!opts) return 0;
  if (opts._.length !== 1) throw new Error('Provide one prompt file');
  const maxTurns = positive(opts['max-turns'] ?? 40, 'maxTurns'), timeout = Number(opts.timeout ?? 1200);
  if (maxTurns > 200) throw new Error('maxTurns must be between 1 and 200');
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('timeout must be positive seconds');
  const exe = resolveTool('vibe', { env });
  if (!exe) { stderr('install yourself from your own terminal: uv tool install mistral-vibe, then vibe --setup\n'); return 1; }
  const cwd = path.resolve(opts.cwd ?? process.cwd()), exportDir = fs.mkdtempSync(path.join(tempRoot, 'toolkit-vibe-'));
  try {
    let raw;
    try { raw = await run(exe, vibeArgs({ promptFile: path.resolve(opts._[0]), cwd, model: opts.model, readOnly: opts['read-only'], maxTurns, timeout, resume: opts.resume, exportDir }), { env, cwd, input: '', timeout: (timeout + 60) * 1000 }); }
    catch (error) { raw = { code: 1, stderr: error.message }; }
    if (opts.events) fs.writeFileSync(path.resolve(opts.events), raw.stdout ?? '');
    let exportData;
    try { exportData = JSON.parse(fs.readFileSync(path.join(exportDir, 'export.json'), 'utf8')); } catch { /* Early errors may have no export. */ }
    const result = classifyVibe({ ...raw, exportData });
    stdout(opts.json ? JSON.stringify(result) + '\n' : result.answer);
    if (result.error) stderr(result.error + '\n');
    if (!opts.json) for (const denial of result.denials) stderr(denial + '\n');
    return ['done', 'empty'].includes(result.outcome) ? 0 : 1;
  } finally { fs.rmSync(exportDir, { recursive: true, force: true }); }
}
export async function apiRun(argv, { env = process.env, stdout = text => process.stdout.write(text), stderr = text => process.stderr.write(text), ...dependencies } = {}) {
  const opts = CLI(`api-run <prompt-file> [--provider P] [--model M] [--effort ${effortValues('api')}] [--max-tokens N] [--max-cost USD] [--system FILE] [--json] | --free-models [--provider P] [--n N]`, argv,
    { values: ['provider', 'model', 'effort', 'max-tokens', 'max-cost', 'system', 'n', 'response-format', 'timeout'], booleans: ['json', 'free-models', 'local'] });
  if (!opts) return 0;
  validateEffort(opts.local ? 'local' : 'api', opts.effort);
  const options = { env, ...dependencies }, service = opts.local ? localProvider(loadConfig(env), opts.provider, options) : api.provider(opts.provider, options);
  if (service.local && (!opts.local || env.FLEET_WORKER !== "1")) throw new Error("use backend local through fleet so GPU reservations are enforced");
  if (opts.timeout !== undefined && !service.local) throw new Error('--timeout is for local jobs');
  const timeout = opts.timeout === undefined ? undefined : Number(opts.timeout);
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) throw new Error('timeout must be positive seconds');
  if (opts['free-models']) {
    if (opts._.length) throw new Error('--free-models does not accept a prompt file');
    stdout((await api.pickFree(positive(opts.n ?? 4, 'n'), service, options)).join('\n') + '\n');
    return 0;
  }
  if (opts._.length !== 1 || opts.n !== undefined) throw new Error('Provide one prompt file');
  if (service.local) {
    const onPhase = phase => stderr(JSON.stringify({ fleetLocalPhase: phase }) + '\n');
    await ensureLocalReady({ ...options, service, runDir: path.dirname(path.resolve(opts._[0])), onPhase, onNote: note => stderr(JSON.stringify({ fleetLocalNote: note }) + '\n') });
    onPhase('generating');
  }
  const result = await api.chat(service, {
    prompt: fs.readFileSync(opts._[0], 'utf8'), model: opts.model,
    ...(timeout !== undefined ? { timeout } : {}),
    ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
    ...(opts['response-format'] !== undefined ? { responseFormat: opts['response-format'] } : {}),
    ...(opts.system ? { system: fs.readFileSync(opts.system, 'utf8') } : {}),
    ...(opts['max-tokens'] !== undefined ? { maxTokens: positive(opts['max-tokens'], 'max-tokens') } : {}),
    ...(opts['max-cost'] !== undefined ? { maxCostUsd: Number(opts['max-cost']) } : {}),
  }, options);
  if (opts.json) stdout(JSON.stringify({ ...result, reasoning: result.reasoning.slice(0, 20_000) }) + '\n');
  else if (result.answer) stdout(result.answer.trimEnd() + '\n');
  if (result.error) stderr(result.error + '\n');
  return { done: 0, failed: 1, denied: 3, empty: 4, limit: 4, rate_limited: 5, daily_limit: 5 }[result.outcome] ?? 1;
}
export async function imageApiRun(argv, { env = process.env, stdout = text => process.stdout.write(text), ...options } = {}) {
  const opts = CLI('image-api-run PROMPT --model ID --max-cost USD [--n N] [--resolution 1K] [--image FILE] [--out-dir DIR]', argv,
    { values: ['model', 'max-cost', 'n', 'resolution', 'aspect-ratio', 'size', 'quality', 'output-format', 'background', 'seed', 'out-dir'], repeat: ['image'] });
  if (!opts) return 0;
  if (opts._.length !== 1) throw new Error('Provide one prompt file');
  const file = path.resolve(opts._[0]), values = Object.fromEntries(IMAGE_OPTIONS.filter(key => opts[key.replaceAll('_', '-')] !== undefined).map(key => [key, ['n', 'seed'].includes(key) ? Number(opts[key]) : opts[key.replaceAll('_', '-')]]));
  const result = await generateImages(api.provider('openrouter', { env }), { ...values, model: opts.model, maxCostUsd: opts['max-cost'] === undefined ? undefined : Number(opts['max-cost']), prompt: fs.readFileSync(file, 'utf8'), images: opts.image, outDir: opts['out-dir'] }, path.dirname(file), { ...options, env });
  stdout(JSON.stringify(result) + '\n');
  return { done: 0, failed: 1, denied: 3, limit: 4, rate_limited: 5 }[result.outcome] ?? 1;
}
export async function agyFan(argv) {
  const opts = CLI('agy-fan <prompt-file> (--target MODEL... | --n N [--model M]) [--max 4] [--timeout 600] [--add-dir D] [--json-schema S] [--min-chars N] [--stdin] [--no-preamble]', argv,
    { values: ['n', 'model', 'max', 'timeout', 'json-schema', 'min-chars'], repeat: ['target', 'add-dir'], booleans: ['no-preamble', 'stdin'] });
  if (!opts) return 0;
  if (opts._.length !== 1 || Boolean(opts.target) === Boolean(opts.n) || (opts.target && opts.model)) throw new Error('Provide one prompt file and either repeated --target MODEL or --n N [--model M]');
  const targets = opts.target ?? Array(positive(opts.n, 'n')).fill(opts.model);
  const cap = positive(opts.max ?? 4, 'max'), prompt = fs.readFileSync(opts._[0], 'utf8');
  const root = path.join(loadConfig().runsDir, 'agy'); fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, new Date().toISOString().replace(/[:.]/g, '-') + '-'));
  console.log(`Runs: ${dir}`);
  let next = 0, failed = false;
  await Promise.all(Array.from({ length: Math.min(cap, targets.length) }, async () => {
    while (next < targets.length) {
      const i = next++, start = Date.now(), result = await agyJob(prompt, { ...opts, model: targets[i] });
      for (const [ext, value] of [['out', result.out], ['err', result.err], ['rc', `${result.code}\n`]]) fs.writeFileSync(path.join(dir, `${i + 1}.${ext}`), value);
      console.log(`${i + 1}: model ${targets[i] || 'default'}, rc ${result.code}, seconds ${((Date.now() - start) / 1000).toFixed(2)}`);
      failed ||= result.code !== 0;
    }
  }));
  return failed ? 1 : 0;
}
export async function main() {
  try { const command = process.argv[2], fn = { 'codex-run': codexRun, 'codex-image': codexImage, 'agy-run': agyRun, 'agy-fan': agyFan, 'grok-run': grokRun, 'vibe-run': vibeRun, 'api-run': apiRun, 'image-api-run': imageApiRun }[command]; if (!fn) throw new Error(`Unknown runner: ${command}`); process.exitCode = await fn(process.argv.slice(3)); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}

if (isMain(import.meta.url)) await main();
