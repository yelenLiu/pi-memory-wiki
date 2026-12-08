import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Wiki } from "../src/wiki.ts";

const model = process.env.PI_MEMORY_TEST_MODEL;
if (!model || !model.includes("/")) throw new Error("Set PI_MEMORY_TEST_MODEL=provider/model before running the live fixture acceptance.");
const root = mkdtempSync(join(tmpdir(), "pi-memory-live-"));
const agent = join(root, "agent");
const sessions = join(root, "sessions");
const project = join(root, "fixture-project");
const unrelated = join(root, "unrelated-project");
const home = join(root, "wiki-home");
const extension = resolve("src/pi/index.ts");
const wiki = new Wiki(home);
const projectId = "fixture-mail";
const questions = [
  "根据这个项目以往的排障经验，Zephyr Mail Bridge 并行同步出现重复写入时，该以什么粒度加锁？回答结论、适用版本和证据出处。",
  "Zephyr Mail Bridge 两个 mailbox 重叠同步时，应该什么时机提交游标？给出适用条件、证据和可核对的操作标识（如有）。",
  "Zephyr Mail Bridge 0.8 单 mailbox 粒度的锁能解决同一账户两个 mailbox 的重叠写入吗？给出旧结论的状态、当前建议和证据。",
];

const authSource = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent"), "auth.json");

function fixture(path) {
  const [header, ...entries] = readFileSync(path, "utf8").split("\n");
  const parsed = JSON.parse(header);
  parsed.cwd = project;
  writeFileSync(join(sessions, `${parsed.id}.jsonl`), [JSON.stringify(parsed), ...entries].join("\n"));
  return parsed.id;
}

async function withPi(cwd, enabled, action, options = {}) {
  const child = spawn("pi", [
    "--offline", "--mode", "rpc", options.persist ? "--session-dir" : "--no-session",
    ...(options.persist ? [sessions] : []),
    "-a", "--no-extensions", "--no-context-files", "--no-skills", "--no-mcp",
    "--no-prompt-templates", "--no-themes", "--model", model, "--thinking", "off",
    ...(enabled ? ["--extension", extension] : []),
    ...(options.tools === false ? ["--no-tools"] : []),
  ], { cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: sessions, PI_MEMORY_WIKI_HOME: home } });
  const close = once(child, "close");
  // Register rejection handling immediately in case spawn fails before a prompt begins.
  close.catch(() => {});
  const lines = createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.on("data", data => { stderr = (stderr + data).slice(-3000); });
  let seq = 0;
  const write = message => child.stdin.write(JSON.stringify(message) + "\n");
  async function ask(message, decide = () => undefined, command = false) {
    const id = String(++seq);
    const events = [];
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(`Pi timed out for ${message}. ${stderr}`)), 180_000);
      const onClose = () => finish(new Error(`Pi exited before completing ${message}. ${stderr}`));
      function finish(error) {
        clearTimeout(timer);
        lines.removeListener("line", onLine);
        child.removeListener("close", onClose);
        if (error) reject(error);
        else resolve(events);
      }
      function onLine(line) {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        events.push(event);
        try {
          if (event.type === "extension_ui_request") {
            const { method, message: notice } = event;
            if (method === "notify" && event.notifyType !== "info") throw new Error(notice);
            const reply = decide(event);
            if (["editor", "select", "confirm", "input"].includes(method)) {
              write({ type: "extension_ui_response", id: event.id, ...reply });
            }
            if (command && ((method === "notify" && reply?.done) || (method === "editor" && reply?.done))) finish();
          }
          if (event.type === "response" && event.id === id && !event.success) throw new Error(event.error);
          if (event.type === "response" && event.id === id && message === "get_state") finish();
          if (!command && event.type === "agent_end") finish();
        } catch (error) { finish(error); }
      }
      lines.on("line", onLine);
      child.once("close", onClose);
      write(message === "get_state" ? { type: "get_state", id } : { type: "prompt", message, id });
    });
  }
  try {
    const state = (await ask("get_state")).at(-1).data;
    assert.equal(`${state.model?.provider}/${state.model?.id}`, model, stderr);
    return await action(ask);
  } finally {
    child.stdin.end();
    child.kill();
    await close;
  }
}

async function prepare(sessionId, leafId) {
  return withPi(project, true, async ask => {
    let draftId;
    await ask("/dream prepare history", event => {
      if (event.method === "select" && event.title.includes("历史会话")) return { value: event.options.find(item => item.includes(sessionId)) };
      if (event.method === "select" && event.title.includes("叶节点")) return { value: event.options.find(item => item.startsWith(leafId + " ")) };
      if (event.method === "confirm") return { confirmed: true };
      if (event.method === "editor") {
        assert.doesNotMatch(event.prefill, /DISCARDED_BRANCH_TEXT|OMITTED_TRANSCRIPT_TEXT|REPLACED_TRANSCRIPT_TEXT|sk-testsynthetic0000|DO_NOT_SEND_ATTACHMENT/);
        if (event.title.startsWith("未发布")) {
          draftId = event.title.match(/[a-f0-9]{32}/)?.[0];
          return { cancelled: true, done: true };
        }
        return { value: event.prefill };
      }
      return undefined;
    }, true);
    assert.ok(draftId);
    return draftId;
  });
}

async function apply(id) {
  await withPi(project, true, ask => ask(`/dream apply ${id}`, event =>
    event.method === "notify" && event.message.includes("已发布") ? { done: true } : undefined, true));
}

function answer(events) {
  const summary = events.findLast(event => event.type === "agent_end");
  const last = summary?.messages?.findLast(message => message.role === "assistant");
  if (!last || last.stopReason !== "stop") throw new Error(`Pi agent failed: ${last?.stopReason ?? "missing completion"}`);
  return last.content.filter(item => item.type === "text").map(item => item.text).join("\n");
}

try {
  for (const dir of [agent, sessions, project, unrelated, home]) mkdirSync(dir, { mode: 0o700 });
  if (existsSync(authSource)) symlinkSync(authSource, join(agent, "auth.json"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ projects: { [project]: projectId, [unrelated]: "unrelated" } }));
  const first = fixture("fixtures/mail-sync-first.jsonl");
  const second = fixture("fixtures/mail-sync-correction.jsonl");
  const initial = await prepare(first, "a012");
  assert.deepEqual(wiki.topics(wiki.head(), projectId), []);
  await apply(initial);
  console.log(`First synthetic session published through ${model} OAuth/configured auth.`);
  const next = await prepare(second, "b003");
  await apply(next);
  const topics = wiki.topics(wiki.head(), projectId);
  assert.equal(topics.length, 1);
  assert.ok(topics[0].claims.some(claim => claim.status === "superseded"), JSON.stringify(topics));
  console.log("Both synthetic sessions merged into one topic, with an earlier claim superseded.");
  for (const [i, question] of questions.entries()) {
    const enabled = await withPi(project, true, ask => ask(question));
    assert.ok(enabled.some(event => event.type === "tool_execution_start" && event.toolName === "memory_search"), JSON.stringify(enabled.at(-1)));
    assert.ok(enabled.some(event => event.type === "tool_execution_start" && event.toolName === "memory_read"));
    const recalled = answer(enabled);
    assert.match(recalled, /pi:test-mail-correction#b00[123]/);
    assert.match(recalled, /(?:0\.8|macOS 15)/);
    const disabled = answer(await withPi(project, false, ask => ask(question), { tools: false }));
    assert.doesNotMatch(disabled, /pi:test-mail|ZEPHYR-ACCT-LOCK/);
    console.log(`Fresh session ${i + 1} with Wiki: ${recalled.slice(0, 320)}`);
  }
  const other = answer(await withPi(unrelated, true, ask => ask(questions[0])));
  assert.doesNotMatch(other, /pi:test-mail|ZEPHYR-ACCT-LOCK/);
  console.log("The unrelated project returned no fixture evidence.");
} finally {
  rmSync(root, { recursive: true, force: true });
}
