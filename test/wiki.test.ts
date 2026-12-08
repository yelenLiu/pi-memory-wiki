import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { generateDraft, prepareInput, promoteGlobal, verifiedChanges } from "../src/dreaming.ts";
import { execFileSync } from "node:child_process";
import { digest, loadMappings, resolveProject } from "../src/project.ts";
import { autoSettings, setAutoSettings, setupProject } from "../src/settings.ts";
import memoryWiki from "../src/pi/index.ts";
import { maintainAutomatically, queueAutomaticBranch } from "../src/pi/automatic.ts";
import { availableEvidence, collectSession, loadSession } from "../src/pi/sessions.ts";
import { rankTopics, Wiki } from "../src/wiki.ts";

const first = "fixtures/mail-sync-first.jsonl";
const correction = "fixtures/mail-sync-correction.jsonl";
const slug = "zephyr-mail-sync";
const projectA = "zephyr";
const topic = (claims: unknown[]) => [{ slug, title: "Zephyr Mail Bridge 并行同步", tags: ["邮件", "mailbox", "游标"], claims }];
const old = {
  conclusion: "按 mailbox 分别加锁可以防止重叠同步中的重复写入。",
  scope: "macOS 15，Bridge 0.8，一个账户两个 mailbox 重叠同步",
  status: "verified", evidence: ["pi:test-mail-first#a009", "pi:test-mail-first#a010"],
};
const replacement = {
  conclusion: "按账户加锁，所有写入成功后提交游标。",
  scope: old.scope, status: "verified", evidence: ["pi:test-mail-correction#b002", "pi:test-mail-correction#b003"],
};
function answers(...values: unknown[]) {
  let next = 0;
  return async () => JSON.stringify(values[next++]);
}

test("reads the selected Pi v3 branch and projects context edits before redaction", () => {
  const session = loadSession(first);
  assert.deepEqual(session.leaves.map(({ id }) => id), ["a012", "a003"]);
  const selected = collectSession(session, "a012", projectA);
  const payload = JSON.stringify(selected.evidence);
  assert.match(payload, /test-mail-first#a005.*实验环境/);
  assert.match(payload, /test-mail-first#a009.*mail-sync fixture test/);
  assert.doesNotMatch(payload, /DISCARDED|OMITTED|REPLACED|sk-testsynthetic|DO_NOT_SEND|VERY_LONG_TOOL_OUTPUT/);
  assert.deepEqual(selected.compactions, ["a008 → a007"]);
  assert.deepEqual([...availableEvidence(session.path, session.header.id, ["a005", "missing"])], ["a005"]);
  assert.equal(availableEvidence("missing.jsonl", session.header.id, ["a005"]).size, 0);
  const other = collectSession(session, "a003", projectA);
  assert.match(JSON.stringify(other.evidence), /DISCARDED_BRANCH_TEXT/);
});

test("damaged and partially-written transcripts are rejected", t => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-memory-session-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const path = join(tmp, "partial.jsonl");
  const content = readFileSync(first, "utf8");
  writeFileSync(path, content.trimEnd());
  assert.throws(() => loadSession(path), /未完整写入或正在变化/);
  writeFileSync(path, content + "bad\n");
  assert.throws(() => loadSession(path), /不是有效 JSON/);
});

test("reviews and atomically merges two sessions, keeping superseded evidence and project isolation", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-memory-wiki-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const wiki = new Wiki(tmp);
  const start = wiki.initialize();
  const a = collectSession(loadSession(first), "a012", projectA);
  const b = collectSession(loadSession(correction), "b003", projectA);
  const p1 = prepareInput(wiki, projectA, [a]);
  const initial = await generateDraft(p1, answers("findings", [], topic([old])), async () => true);
  assert.ok(initial);
  const firstId = wiki.saveDraft(initial);
  assert.match(wiki.review(firstId, projectA), /\+.*mailbox 分别加锁/);
  assert.equal(wiki.read(start, projectA, slug), undefined);
  assert.equal(wiki.head(), start);
  assert.throws(() => wiki.apply(firstId, "other"), /其他项目/);
  const publication = wiki.apply(firstId, projectA);
  assert.equal(publication.applied, true);
  assert.equal(wiki.apply(firstId, projectA).applied, false);
  assert.equal(prepareInput(wiki, projectA, [a]).imports.length, 0);
  const oldTopic = wiki.read(publication.commit, projectA, slug)!;
  const oldId = oldTopic.claims[0].id;

  const p2 = prepareInput(wiki, projectA, [b]);
  const rejected = await generateDraft(p2, answers("findings", [slug]), async () => false);
  assert.equal(rejected, undefined);
  await assert.rejects(generateDraft(p2, async () => { throw new Error("model offline"); }, async () => true), /model offline/);
  await assert.rejects(generateDraft(p2, answers("findings", [slug], topic([{ ...replacement, evidence: ["pi:invented#ref"] }]), topic([{ ...replacement, evidence: ["pi:invented#ref"] }])),
    async () => true), /证据之外/);
  assert.equal(wiki.head(), publication.commit);

  const updated = await generateDraft(p2, answers("findings", [slug], topic([{ ...replacement, supersedes: [oldId] }])), async docs => {
    assert.match(docs, /mailbox 分别加锁/);
    return true;
  });
  assert.ok(updated);
  const updateId = wiki.saveDraft(updated);
  assert.match(wiki.review(updateId, projectA), /\+.*superseded/);
  const stale = wiki.saveDraft({ ...updated, imports: [{ ...updated.imports[0], fingerprint: digest("distinct") }] });
  assert.equal(wiki.read(publication.commit, projectA, slug)!.claims[0].status, "verified");
  const latest = wiki.apply(updateId, projectA).commit;
  assert.throws(() => wiki.apply(stale, projectA), /版本已改变/);
  assert.equal(wiki.head(), latest);
  assert.deepEqual(wiki.imports(latest, projectA).map(record => record.version), [3, 3]);
  const next = wiki.read(latest, projectA, slug)!;
  assert.deepEqual(next.claims.map(claim => claim.status), ["superseded", "verified"]);
  assert.equal(next.claims[0].replacedBy, next.claims[1].id);
  assert.deepEqual(next.claims[0].evidence, old.evidence);
  assert.deepEqual(next.claims[1].evidence, replacement.evidence);
  assert.deepEqual(rankTopics(wiki.topics(latest, projectA), "账户游标").map(topic => topic.slug), [slug]);
  assert.deepEqual(wiki.topics(latest, "other"), []);
  assert.deepEqual(wiki.topics(start, projectA), []);
});

test("setup updates one managed block and preserves existing AGENTS.md", t => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-memory-setup-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const agent = join(tmp, "agent");
  const wiki = join(tmp, "memory");
  const project = join(tmp, "project");
  mkdirSync(project);
  const agents = join(project, "AGENTS.md");
  writeFileSync(agents, "# Original\r\n\r\nKeep this.\r\n");
  setupProject(agent, wiki, project, projectA, { mode: "draft", provider: "fixture" });
  setupProject(agent, wiki, project, projectA, { mode: "draft", provider: "fixture" });
  const content = readFileSync(agents, "utf8");
  assert.ok(content.startsWith("# Original\r\n\r\nKeep this.\r\n"));
  assert.equal(content.match(/pi-memory-wiki:start/g)?.length, 1);
  assert.ok(content.includes(join(wiki, "wiki")));
  const userAgents = readFileSync(join(agent, "AGENTS.md"), "utf8");
  assert.match(userAgents, /Global memory/);
  assert.equal(userAgents.match(/pi-memory-wiki-global:start/g)?.length, 1);
  assert.deepEqual(autoSettings(wiki, projectA), { mode: "draft", provider: "fixture" });
  writeFileSync(join(wiki, "config.json"), JSON.stringify({ projects: { [project]: "explicit" } }));
  mkdirSync(join(project, "submodule"));
  assert.equal(resolveProject(join(project, "submodule"), loadMappings(wiki)).projectId, "explicit");
});

for (const mode of ["draft", "publish"] as const) {
  test(`automatic Dreaming enforces provider and rolling cooldown in ${mode} mode`, async t => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-memory-automatic-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const project = join(tmp, "project");
    const home = join(tmp, "memory");
    mkdirSync(project);
    mkdirSync(home);
    writeFileSync(join(home, "config.json"), JSON.stringify({ projects: { [project]: projectA } }));
    const lines = readFileSync(first, "utf8").split("\n");
    lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), cwd: project });
    const source = join(tmp, "fixture.jsonl");
    writeFileSync(source, lines.join("\n"));
    const wiki = new Wiki(home);
    const responses = ["candidates", "[]", JSON.stringify(topic([old]))];
    const notifications: string[] = [];
    let calls = 0;
    const ctx = {
      model: { provider: "fixture", id: "memory-test", api: "fixture-test-api" },
      sessionManager: {
        getSessionFile: () => source,
        getLeafId: () => "a012",
        getSessionId: () => "test-mail-first",
      },
      modelRegistry: {
        streamSimple(_model: unknown, context: { messages: unknown[]; tools: unknown[] }) {
          assert.deepEqual(context.tools, []);
          const excerpt = JSON.stringify(context.messages);
          assert.doesNotMatch(excerpt, /DISCARDED_BRANCH_TEXT|OMITTED_TRANSCRIPT_TEXT|REPLACED_TRANSCRIPT_TEXT/);
          const text = responses[calls++];
          assert.ok(text);
          return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text }] }) };
        },
      },
      ui: { notify: (message: string) => notifications.push(message) },
    } as unknown as ExtensionContext;
    const signal = new AbortController().signal;
    assert.equal(queueAutomaticBranch(ctx, wiki, projectA), false);
    setAutoSettings(home, projectA, { mode, provider: "other" });
    assert.equal(queueAutomaticBranch(ctx, wiki, projectA), true);
    await maintainAutomatically(ctx, wiki, projectA, signal);
    assert.equal(calls, 0);
    setAutoSettings(home, projectA, { mode, provider: "fixture" });
    assert.equal(queueAutomaticBranch(ctx, wiki, projectA), true);
    await Promise.all([
      maintainAutomatically(ctx, wiki, projectA, signal),
      maintainAutomatically(ctx, wiki, projectA, signal),
    ]);
    assert.equal(calls, 3);
    if (mode === "draft") {
      assert.match(notifications[0], /自动 Dreaming 草稿/);
      const [draft] = readdirSync(join(home, "drafts"));
      assert.deepEqual(wiki.topics(wiki.head()!, projectA), []);
      assert.match(wiki.review(draft, projectA), /mailbox 分别加锁/);
      assert.equal(wiki.apply(draft, projectA).applied, true);
    } else {
      assert.deepEqual(notifications, []);
      assert.equal(wiki.topics(wiki.head()!, projectA).length, 1);
    }
    assert.equal(wiki.beginAutomaticAttempt(projectA, Date.now() + 23 * 60 * 60 * 1000, 24 * 60 * 60 * 1000), false);
    assert.equal(wiki.beginAutomaticAttempt(projectA, Date.now() + 24 * 60 * 60 * 1000, 24 * 60 * 60 * 1000), true);
    assert.equal(wiki.search(wiki.head()!, projectA, "Zephyr 游标")[0]?.slug, slug);
  });
}

test("publishes verified changes only, keeps global citations opaque, and rejects private or unsupported promotion", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-memory-scopes-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const wiki = new Wiki(tmp);
  const source = collectSession(loadSession(correction), "b003", projectA);
  const input = prepareInput(wiki, projectA, [source]);
  const guesses = { ...replacement, status: "unverified", conclusion: "Possible server cache issue." };
  const draft = await generateDraft(input, answers("candidates", [], topic([replacement, guesses])), async () => true);
  assert.ok(draft);
  const { publishable, pending } = verifiedChanges(draft, input.topics);
  assert.equal(pending, true);
  assert.equal(publishable.topics[0].claims.length, 1);
  const global = [{
    slug: "shared-cursor", title: "Shared sync cursor", tags: ["mailbox", "cursor"],
    claims: [{ ...replacement, scope: "Two workers sharing one cursor", basis: "independent-reproduction" }],
  }];
  const privateTopic = structuredClone(global[0]);
  privateTopic.title = "https://private.internal/account";
  const unsupported = structuredClone(global[0]);
  unsupported.claims[0].basis = "project-observation";
  assert.equal(await promoteGlobal(wiki, input, answers([privateTopic]), []), undefined);
  assert.equal(await promoteGlobal(wiki, input, answers([unsupported]), []), undefined);
  const promotion = await promoteGlobal(wiki, input, async () =>
    'Proposed updates:\n```json\n' + JSON.stringify(global) + '\n```', []);
  assert.ok(promotion);
  assert.match(promotion.topics[0].claims[0].evidence[0], /^wiki:[a-f0-9]{32}$/);
  assert.doesNotMatch(JSON.stringify(promotion.topics), /pi:test-mail/);
  assert.deepEqual(Object.values(promotion.provenance), [replacement.evidence]);
  const base = wiki.head()!;
  const { commit } = wiki.publish({ ...publishable, global: promotion });
  assert.deepEqual(wiki.search(base, undefined, "cursor"), []);
  assert.deepEqual(wiki.search(commit, undefined, "cursor").map(topic => topic.slug), ["shared-cursor"]);
  assert.deepEqual(wiki.search(commit, "other", "mailbox cursor"), []);
  assert.equal(wiki.read(commit, "other", slug), undefined);
  assert.equal(wiki.read(commit, projectA, slug)?.claims.length, 1);
  assert.equal(wiki.read(commit, undefined, "shared-cursor")?.claims[0].status, "verified");
  const git = (...args: string[]) => execFileSync("git", [`--git-dir=${wiki.repo}`, ...args], { encoding: "utf8" });
  assert.doesNotMatch(git("show", `${commit}:global/topics/shared-cursor.md`), /pi:test-mail|projects\//);
  assert.match(git("show", `${commit}:projects/${projectA}/_global-provenance.json`), /pi:test-mail-correction#b003/);
  assert.equal(prepareInput(wiki, projectA, [{ ...source, source: { ...source.source, leafId: "new-leaf" } }]).hasNewVerification, false);
});

test("Pi tools search both scoped trees and refresh the pinned commit on the next conversational run", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-memory-retrieval-"));
  const oldEnvironment = process.env.PI_MEMORY_WIKI_HOME;
  process.env.PI_MEMORY_WIKI_HOME = tmp;
  t.after(() => {
    if (oldEnvironment === undefined) delete process.env.PI_MEMORY_WIKI_HOME;
    else process.env.PI_MEMORY_WIKI_HOME = oldEnvironment;
    rmSync(tmp, { recursive: true, force: true });
  });
  const project = join(tmp, "project");
  const other = join(tmp, "other");
  mkdirSync(project);
  mkdirSync(other);
  writeFileSync(join(tmp, "config.json"), JSON.stringify({ projects: { [project]: projectA, [other]: "unrelated" } }));
  const wiki = new Wiki(tmp);
  const sources = collectSession(loadSession(correction), "b003", projectA);
  const input = prepareInput(wiki, projectA, [sources]);
  const sharedSlug = "mailbox-cursors";
  const projectTopics = topic([replacement]).map(topic => ({ ...topic, slug: sharedSlug }));
  const draft = await generateDraft(input, answers("findings", [], projectTopics), async () => true);
  assert.ok(draft);
  const promote = [{
    slug: sharedSlug, title: "General mailbox sync", tags: ["cursor", "mailbox"],
    claims: [{ ...replacement, scope: "Shared cursor across two workers", basis: "independent-reproduction" }],
  }];
  const global = await promoteGlobal(wiki, input, answers(promote), []);
  assert.ok(global);
  const hooks = new Map<string, (_event: unknown, ctx: ExtensionToolContext) => void>();
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  memoryWiki({
    on: (name: string, handler: (_event: unknown, ctx: ExtensionToolContext) => void) => hooks.set(name, handler),
    registerTool: (definition: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.set(definition.name, definition),
    registerCommand: () => {},
  } as unknown as ExtensionAPI);

  const context = (cwd: string, trusted = true) => ({
    cwd, isProjectTrusted: () => trusted, sessionManager: { getSessionId: () => cwd }, ui: { notify: () => {} },
  } as unknown as ExtensionToolContext);
  const start = hooks.get("before_agent_start")!;
  const execute = async (name: string, params: Record<string, string>, ctx: ExtensionToolContext) => {
    const result = await tools.get(name)!.execute("test-call", params, undefined, undefined, ctx);
    return result.content.map(item => item.type === "text" ? item.text : "").join("\n");
  };
  const current = context(project);
  start({}, current);
  const unrelated = prepareInput(wiki, "unrelated", [{
    ...sources, source: { ...sources.source, projectId: "unrelated" },
  }]);
  wiki.publish({ version: 1, projectId: "unrelated", base: unrelated.base, imports: unrelated.imports, topics: [] });
  const { commit } = wiki.publish({ ...draft, global });
  assert.match(await execute("memory_search", { query: "mailbox" }, current), /No published memory/);
  start({}, current);
  const both = await execute("memory_search", { query: "mailbox" }, current);
  assert.match(both, new RegExp(commit.slice(0, 12)));
  assert.match(both, /scope=project[\s\S]*scope=global/);
  assert.match(await execute("memory_read", { slug: sharedSlug, scope: "project" }, current), /pi:test-mail-correction/);
  assert.doesNotMatch(await execute("memory_read", { slug: sharedSlug, scope: "global" }, current), /pi:test-mail-correction/);
  assert.match(await execute("memory_search", { query: "mailbox" }, context(other)), /scope=global/);
  assert.doesNotMatch(await execute("memory_search", { query: "mailbox" }, context(other)), /scope=project/);
  assert.match(await execute("memory_search", { query: "mailbox" }, context(project, false)), /scope=global/);
  assert.match(await execute("memory_read", { slug: sharedSlug, scope: "project" }, context(other)), /unavailable/);
});
