import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { Wiki } from "../src/wiki.ts";
import { autoDirectory, autoSettings } from "../src/settings.ts";

const model = process.env.PI_MEMORY_TEST_MODEL;
const workflowOnly = process.argv.includes("--workflow-only");
const globalOnly = process.argv.includes("--global-only") || workflowOnly;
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
    "-a", "--no-extensions", "--no-context-files", "--no-skills", "--no-mcp", "--no-builtin-tools",
    "--no-prompt-templates", "--no-themes", "--model", model, "--thinking", "off",
    ...(enabled ? ["--extension", extension] : []),
    ...(options.tools === false ? ["--no-tools"] : []),
  ], { cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: sessions, PI_MEMORY_WIKI_HOME: home } });
  const close = once(child, "close");
  // Register rejection handling immediately in case spawn fails before a prompt begins.
  close.catch(() => {});
  const lines = createInterface({ input: child.stdout });
  if (options.persist) lines.on("line", line => {
    try {
      const event = JSON.parse(line);
      if (event.type === "extension_ui_request" && event.method === "notify" && event.notifyType !== "info") {
        console.warn(event.message);
      }
    } catch {
      // Pi may write non-RPC output during startup.
    }
  });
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
  if (!globalOnly) {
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
  }

  const destination = join(root, "atomic-rename.txt");
  const replacement = join(root, "atomic-rename.tmp");
  writeFileSync(destination, "original");
  writeFileSync(replacement, "replacement");
  const descriptor = openSync(destination, "r");
  try {
    renameSync(replacement, destination);
    assert.equal(readFileSync(destination, "utf8"), "replacement");
    assert.equal(readFileSync(descriptor, "utf8"), "original");
  } finally {
    closeSync(descriptor);
  }

  if (workflowOnly) {
    const doc = join(root, "fixture-corpus.md");
    writeFileSync(doc, "# Synthetic service notes\n\nThe demo retry loop stops after three attempts per request. This is the contract for fixture version 9.\n");
    await withPi(project, true, async ask => {
      await ask(`/dream build ${doc}`, event => {
        if (event.method === "confirm") return { confirmed: true };
        if (event.method === "notify" && event.message.includes("文档 Wiki 已完成")) return { done: true };
        return undefined;
      }, true);
      assert.match(JSON.stringify(wiki.topics(wiki.head(), projectId)), /doc:[a-f0-9]{32}#L/);
      await ask("/dream organize", event => {
        if (event.method === "confirm") return { confirmed: true };
        if (event.method === "notify" && event.message.includes("整理完成")) return { done: true };
        return undefined;
      }, true);
      assert.match(wiki.readMetadata(wiki.head(), projectId, "SKILL.md"), /CONFLICT/);
    });
    console.log("Live Pi completed the document build and a standalone whole-Wiki Organizer run.");
  }

  await withPi(project, true, async ask => {
    await ask("/dream setup", event => {
      if (event.method === "select") return { value: event.options.find(item => item.startsWith("允许贡献")) };
      if (event.method === "confirm") return { confirmed: !event.title.includes("01:00") };
      if (event.method === "notify" && event.message.includes("配置已保存")) return { done: true };
      return undefined;
    }, true);
    const config = autoSettings(home, projectId);
    assert.equal(config.mode, "publish");
    assert.equal(config.provider, model.split("/")[0]);
    assert.equal(config.contributeGlobal, true);
    assert.equal(config.workflow.model, model.slice(model.indexOf("/") + 1));
    assert.match(readFileSync(join(agent, "AGENTS.md"), "utf8"), /global\//);
    assert.match(readFileSync(join(project, "AGENTS.md"), "utf8"), /projects\/fixture-mail\//);
    answer(await ask("本轮是独立的最小复现实验，不依赖当前项目。我确认用 Node.js 实测了同一文件系统内的 POSIX rename 原子替换：先打开旧文件描述符，再用同目录临时文件替换目标。替换后新打开的路径读到新内容，已有描述符保持读到旧内容。此验证不涉及掉电持久性，希望把这条可复用经验记到全局 Wiki。请简单回复收到。"));
    const queue = join(autoDirectory(home, projectId), "queue");
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && (!existsSync(queue) || !readdirSync(queue).length)) await delay(100);
    assert.ok(readdirSync(queue).length, "Pi did not persist the completed branch.");
  }, { persist: true });

  const pi = resolve(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());
  const nightly = execFileSync(process.execPath, ["src/pi/nightly.mjs", agent, home, pi], { encoding: "utf8", timeout: 360_000 });
  console.log(nightly.trim());
  const global = wiki.topics(wiki.head(), undefined);
  assert.ok(global.some(topic => /rename/i.test([topic.slug, topic.title, ...topic.tags].join(" ")) &&
    topic.claims.some(claim => claim.status === "verified" && claim.evidence.some(id => /^wiki:[a-f0-9]{32}$/.test(id)))), JSON.stringify(global));
  const globalRecall = await withPi(unrelated, true, ask => ask("用全局记忆查一下，同一文件系统 rename 原子替换后，已经打开的旧文件描述符能读到什么？请逐字复制工具输出中以 wiki: 开头的全局证据 ID。"));
  assert.ok(globalRecall.some(event => event.type === "tool_execution_start" && event.toolName === "memory_search"));
  assert.ok(globalRecall.some(event => event.type === "tool_execution_start" && event.toolName === "memory_read"));
  assert.match(answer(globalRecall), /wiki:[a-f0-9]{32}/);
  assert.doesNotMatch(answer(globalRecall), /pi:test-mail|ZEPHYR-ACCT-LOCK/);
  console.log("Automatic Dreaming published a verified independent reproduction to global memory. An unrelated project retrieved only the global citation.");

  await withPi(project, true, async ask => {
    await ask("/dream history global", event => {
      if (event.method === "select") return { value: event.options[0] };
      if (event.method === "editor") {
        assert.match(event.prefill, /global\/topics\//);
        return { cancelled: true, done: true };
      }
      return undefined;
    }, true);
    await ask("/dream rollback run", event => {
      if (event.method === "select") return { value: event.options[0] };
      if (event.method === "confirm") return { confirmed: true };
      if (event.method === "notify" && event.message.includes("整轮回滚已发布")) return { done: true };
      return undefined;
    }, true);
  });
  assert.deepEqual(wiki.topics(wiki.head(), undefined), []);
  if (workflowOnly) assert.match(JSON.stringify(wiki.topics(wiki.head(), projectId)), /doc:[a-f0-9]{32}#L/);
  console.log("Pi showed the published change and rolled back one complete run while preserving the earlier Wiki.");
} finally {
  rmSync(root, { recursive: true, force: true });
}
