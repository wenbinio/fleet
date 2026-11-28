import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { capture } from "../core/lib/toolkit.mjs";
import { AGY_ARGV_PROMPT_MAX, AGY_EXIT, agyCommand, agyData, agyJob, agyResetSeconds, classifyAgy, planOnly, preamble } from "../core/lib/runners.mjs";

const real = name => fs.readFileSync(new URL(`./fixtures/agy-real/${name}`, import.meta.url), "utf8");
const NOW = Date.parse("2026-11-28T09:30:00.000Z");
function scratch(t) {
  const root = fileURLToPath(new URL("../.test-tmp/", import.meta.url)); fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, "agy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test("short prompts stay on -p; long prompts go to agy on stdin as one stream-json message", () => {
  const short = agyCommand("What is 6*7?", { model: "gemini-4-neon-high", "add-dir": ["."], timeout: 60 });
  assert.equal(short.stdin, false); assert.equal(short.input, "");
  assert.equal(short.args[short.args.indexOf("-p") + 1], `${preamble}\n\nWhat is 6*7?`);
  assert.deepEqual(short.args.slice(short.args.indexOf("--output-format"), short.args.indexOf("--output-format") + 2), ["--output-format", "json"]);
  for (const flag of ["--mode", "--model", "--add-dir", "--print-timeout"]) assert.ok(short.args.includes(flag), flag);

  const prompt = "x".repeat(154_000) + "\nThe real question.";
  const long = agyCommand(prompt, { model: "gemini-4-neon-high", "json-schema": "{}" });
  assert.equal(long.stdin, true); assert.ok(!long.args.includes("-p"));
  assert.deepEqual(long.args.slice(0, 4), ["--input-format", "stream-json", "--output-format", "stream-json"]);
  assert.ok(long.args.join(" ").length < 1000, "the command line no longer carries the prompt");
  assert.ok(long.input.endsWith("\n")); assert.equal(long.input.trim().split("\n").length, 1);
  assert.deepEqual(JSON.parse(long.input), { event: "user", message: { content: `${preamble}\n\n${prompt}` } });

  assert.equal(agyCommand("x".repeat(AGY_ARGV_PROMPT_MAX), { "no-preamble": true }).stdin, false);
  assert.equal(agyCommand("x".repeat(AGY_ARGV_PROMPT_MAX + 1), { "no-preamble": true }).stdin, true);
  assert.equal(agyCommand("short", { stdin: true }).stdin, true);
  assert.match(preamble, /do not write an implementation plan, ask for approval or ask questions first/);
});

test("a 154 KB prompt reaches a real child process on stdin and the stream-json result is the answer", async t => {
  const dir = scratch(t), fake = path.join(dir, "fake-agy.mjs");
  // A stand-in for agy: refuses -p, reads one stream-json message from stdin, answers like agy 1.5.19 does.
  fs.writeFileSync(fake, `
    let input = ''; process.stdin.setEncoding('utf8');
    process.stdin.on('data', d => input += d);
    process.stdin.on('end', () => {
      const args = process.argv.slice(2);
      if (args.includes('-p') || args.join(' ').length > 2000) { console.error('prompt on the command line'); process.exit(9); }
      const message = JSON.parse(input.trim());
      const ok = message.event === 'user' && message.message.content.endsWith('What is the secret word?');
      console.log(JSON.stringify({ event: 'init', conversation_id: 'c1' }));
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: ok ? 'pelican ' + message.message.content.length + '\\n' : '', num_turns: 1 } }));
    });`);
  const prompt = "Filler line that you should ignore entirely. ".repeat(3400) + "\n\nWhat is the secret word?";
  assert.ok(prompt.length > 150_000);
  const result = await agyJob(prompt, { model: "gemini-4-neon-high" }, { run: (exe, args, options) => capture(process.execPath, [fake, ...args], options) });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.out, `pelican ${preamble.length + 2 + prompt.length}\n`);
  if (process.platform === "win32") {
    // The old way: the same prompt as an argument fails before the process starts.
    const old = await capture(process.execPath, ["-e", "0", prompt]).then(r => r, e => ({ error: e }));
    assert.ok(old.error?.code === "ENAMETOOLONG" || /ENAMETOOLONG/.test(old.error?.message ?? old.stderr ?? ""), "Windows refuses a 150 KB argument");
  }
});

test("stream-json output is read from the final result event (real agy 1.5.19 capture)", () => {
  const stdout = real("stream-success.stdout.jsonl");
  assert.equal(agyData(stdout).response, "42\n");
  assert.deepEqual(classifyAgy({ code: 0, stdout, stderr: "" }), { code: 0, out: "42\n", err: "" });
  assert.equal(agyData("not json"), undefined);
});

test("quota exhaustion is a quota state with the parsed reset time, in json and stream-json mode", () => {
  for (const [stdoutFile, stderrFile] of [["quota.stdout.json", "quota.stderr.txt"], ["quota-stream.stdout.jsonl", "quota-stream.stderr.txt"]]) {
    const result = classifyAgy({ code: 3, stdout: real(stdoutFile), stderr: real(stderrFile) }, false, { now: NOW });
    const seconds = agyResetSeconds(real(stderrFile));
    assert.equal(result.code, AGY_EXIT.limit); assert.equal(result.out, "");
    assert.equal(result.quota.message.startsWith("Individual quota reached."), true);
    assert.equal(result.quota.resetsInSeconds, seconds);
    assert.equal(result.quota.nextAt, new Date(NOW + seconds * 1000).toISOString());
    assert.equal(result.err, `quota: ${result.quota.message} (resets at ${result.quota.nextAt})\n`);
  }
  // Exit 3 on its own is agy's quota code, not a denial: an empty result with no quota text stays an error.
  assert.equal(classifyAgy({ code: 3, stdout: "{}", stderr: "" }).code, 1);
  // The message from the brief, stderr only.
  const brief = classifyAgy({ code: 1, stdout: "", stderr: "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h23m0s." }, false, { now: NOW });
  assert.equal(brief.code, 4); assert.equal(brief.quota.resetsInSeconds, 4 * 3600 + 23 * 60);
  assert.equal(brief.quota.nextAt, "2026-11-28T13:53:00.000Z");
  const noTime = classifyAgy({ code: 0, stdout: '{"error":{"message":"quota exhausted"}}', stderr: "" });
  assert.equal(noTime.code, 4); assert.equal(noTime.quota.nextAt, undefined); assert.equal(noTime.err, 'quota: {"message":"quota exhausted"}\n');
  for (const [text, seconds] of [["Resets in 3h41m16s.", 13276], ["resets in 59m2s", 3542], ["Resets in 12s", 12], ["Resets in 1h0m0s", 3600], ["no time", null]]) assert.equal(agyResetSeconds(text), seconds, text);
});

test("plan-mode replies that ask for approval or questions are plan_only, with the reply kept", () => {
  const stdout = real("plan-question.stdout.json"), reply = JSON.parse(stdout).response;
  const result = classifyAgy({ code: 0, stdout, stderr: "" });
  assert.equal(result.code, AGY_EXIT.plan_only); assert.equal(result.out, reply.trimEnd() + "\n");
  assert.match(result.err, /^plan: agy replied with a plan or a question instead of the answer \(asks for approval\)\n$/);

  const wrap = response => JSON.stringify({ status: "SUCCESS", response });
  const plans = [
    "I have drafted the structure in [implementation_plan.md](file:///C:/x/brain/implementation_plan.md). Let me know.",
    "## Plan\n1. Read the notes.\n2. Write the section.\n\nApprove the plan and I will output the full essay.",
    "Here is the approach.\n\nOnce you approve, I'll write all ten answers.",
    "Plan:\n- Part A\n- Part B\n\nShall I proceed?",
    "## Implementation plan\n" + "Step detail. ".repeat(200) + "\nWould you like me to proceed with writing it?",
  ];
  for (const response of plans) assert.equal(classifyAgy({ code: 0, stdout: wrap(response), stderr: "" }).code, 6, response.slice(0, 60));

  const answers = [
    "42",
    // A long, finished answer that discusses a plan and closes with an offer is still an answer.
    "Under a scheme of arrangement the court must approve the plan before it binds creditors. ".repeat(30) + "\nWould you like me to draft a shorter version?",
    "The hearsay rule excludes the statement. " + "Analysis. ".repeat(50),
  ];
  for (const response of answers) assert.equal(classifyAgy({ code: 0, stdout: wrap(response), stderr: "" }).code, 0, response.slice(0, 60));
  // Structured output is the requested structure, so it is never second-guessed.
  assert.equal(classifyAgy({ code: 0, stdout: JSON.stringify({ status: "SUCCESS", response: "Shall I proceed?", structured_output: { ok: true } }), stderr: "" }, true).code, 0);
  // The caller's own length expectation.
  assert.equal(planOnly("Short.", { minChars: 2000 }), "reply is 6 characters, expected at least 2000");
  assert.equal(classifyAgy({ code: 0, stdout: wrap("Short."), stderr: "" }, false, { minChars: 2000 }).code, 6);
  assert.equal(classifyAgy({ code: 0, stdout: wrap("x".repeat(2000)), stderr: "" }, false, { minChars: 2000 }).code, 0);
});

test("agyJob passes --min-chars through and reports run failures as errors", async () => {
  const seen = [];
  const run = async (exe, args, options) => { seen.push({ args, options }); return { code: 0, stdout: JSON.stringify({ status: "SUCCESS", response: "brief" }), stderr: "" }; };
  assert.equal((await agyJob("q", { "min-chars": "100" }, { run })).code, 6);
  assert.equal(seen[0].options.input, ""); assert.equal(seen[0].options.timeout, 600_000);
  assert.equal((await agyJob("q", {}, { run: async () => { throw new Error("spawn failed"); } })).err, "spawn failed\n");
  await assert.rejects(agyJob("q", { "min-chars": "0" }, { run }), /min-chars must be a positive integer/);
});
