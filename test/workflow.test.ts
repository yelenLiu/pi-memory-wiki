import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectSession, loadSession } from "../src/pi/sessions.ts";
import { nightlyDefinition } from "../src/pi/schedule.ts";
import { digest } from "../src/project.ts";
import { Wiki } from "../src/wiki.ts";
import type { Claim, Topic } from "../src/topics.ts";
import { runWorkflow, workflowReports } from "../src/workflow/engine.ts";
import type { Worker } from "../src/workflow/engine.ts";
import { availableDocument, documentInput, documentPaths, sessionInput } from "../src/workflow/inputs.ts";
import { organize } from "../src/workflow/organizer.ts";
import type { TestContext } from "node:test";

function scratch(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pi-memory-workflow-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

const projectId = "fixture";
const noChanges = { moves: [], pages: [], conflicts: [], supersedes: [] };
const makeClaim = (name: string, evidence: string[]): Claim => ({
  id: digest(name).slice(0, 20), conclusion: name, scope: "same account", status: "verified", evidence,
});

test("organizes an existing whole Wiki, fixes links, retains conflicts, and rolls back one scope", async t => {
  const wiki = new Wiki(scratch(t));
  const base = wiki.initialize();
  const old = makeClaim("Per-mailbox locking is enough.", ["pi:old#one"]);
  const correction = { ...makeClaim("Use the account lock.", ["pi:new#one"]), date: "2026-12-02" };
  const a = makeClaim("Shared cursor is written after data.", ["pi:old#two"]);
  const b = makeClaim("Shared cursor is written before data.", ["pi:other#one"]);
  const topics: Topic[] = [
    { slug: "locking", title: "Locking", tags: ["sync"], claims: [old, a], links: ["misc", "missing"] },
    { slug: "mailbox", title: "Mailbox", tags: ["sync"], claims: [correction, b] },
    { slug: "misc", title: "Misc", tags: [], claims: [makeClaim("Single writer.", ["pi:reader#one"])], links: ["mailbox"] },
  ];
  const original = wiki.publish({ version: 1, base, projectId, imports: [], topics }).commit;
  const unrelated = wiki.publish({ version: 1, base: original, projectId: "other", imports: [], topics: [topics[2]] }).commit;
  const worker: Worker = async work => {
    if (work.role === "lead") return { extract: [], resolve: false, analyze: [], organize: ["project"] };
    assert.equal(work.role, "organizer");
    const contents = work.pages.map(page => work.readPage(page.number)).join("\n");
    assert.ok(contents.includes("Per-mailbox locking"));
    assert.ok(contents.includes("Single writer"));
    return {
      moves: [{ from: "mailbox", to: "locking" }, { from: "misc", to: "sync-notes" }],
      pages: [{ slug: "locking", description: "Locking and cursor safety", domain: "Mail", links: ["sync-notes"] }],
      conflicts: [[`locking#${a.id}`, `mailbox#${b.id}`]],
      supersedes: [{ old: `locking#${old.id}`, current: `mailbox#${correction.id}`, reason: "Same runner and account, followed by a direct correction." }],
    };
  };
  const report = await runWorkflow({ wiki, projectId, mode: "organize", inputs: [], worker });
  assert.ok(report.commit);
  const organized = wiki.topics(report.commit, projectId);
  assert.deepEqual(organized.map(page => page.slug), ["locking", "sync-notes"]);
  assert.deepEqual(organized[0].links, ["sync-notes"]);
  assert.deepEqual(organized[1].links, ["locking"]);
  assert.equal(organized[0].claims.find(claim => claim.id === old.id)?.status, "superseded");
  assert.deepEqual(organized[0].claims.find(claim => claim.id === a.id)?.conflicts, [`locking#${b.id}`]);
  assert.deepEqual(organized[0].claims.flatMap(claim => claim.evidence).sort(), ["pi:new#one", "pi:old#one", "pi:old#two", "pi:other#one"]);
  assert.match(wiki.changes(report.commit, projectId), /CONFLICT/);
  assert.match(wiki.changes(report.commit, projectId), /## Mail/);
  assert.match(wiki.readMetadata(report.commit, projectId, "SKILL.md")!, /CONFLICT/);
  assert.equal(wiki.history(projectId)[0].commit, report.commit);
  assert.equal(wiki.history(projectId).at(-1)?.commit, base);
  assert.equal(wiki.history("other")[0].commit, unrelated);
  const restored = wiki.restore(original, projectId, report.commit);
  assert.deepEqual(wiki.topics(restored, projectId).map(page => page.slug), ["locking", "mailbox", "misc"]);
  assert.equal(wiki.read(restored, "other", "misc")?.title, "Misc");
  assert.throws(() => wiki.restore(base, projectId, report.commit!), /已变化/);
});

test("document flow runs Extractor and Resolver before Analyzer, and refuses to publish incomplete coverage", async t => {
  const folder = scratch(t);
  const docs = join(folder, "corpus");
  mkdirSync(docs);
  writeFileSync(join(docs, "one.md"), "Same account shares a cursor.\n");
  writeFileSync(join(docs, "two.eml"), "Subject: Test result\nContent-Type: text/plain; charset=utf-8\n\nWrite completes before the cursor changes.\n");
  const inputs = documentPaths(docs).map(path => documentInput(path, projectId));
  const wiki = new Wiki(join(folder, "wiki-data"));
  const expected = inputs.map((_input, index) => `input-${index + 1}`);
  let allowRead = false;
  let replayCalls = 0;
  const worker: Worker = async work => {
    replayCalls++;
    if (work.role === "lead") return { extract: expected, resolve: true, analyze: expected, organize: ["project"] };
    const pages = work.pages.filter(page => page.required || work.role === "resolver");
    const texts = pages.filter(page => allowRead || work.role !== "extractor" || !page.required).map(page => work.readPage(page.number));
    if (work.role === "organizer") return noChanges;
    const resolution = {
      topic: "cursor", title: "Cursor", tags: [], conclusion: "The two documents combine to describe cursor ordering.",
      scope: "the supplied corpus", status: "verified", kind: "document", evidence: inputs.map(input => input.pages[0][0].id),
    };
    if (work.role === "resolver") {
      assert.match(work.inspectWiki!("cursor"), /Document finding/);
      return { facts: [resolution], gaps: [] };
    }
    const evidence = texts.find(text => text.includes("doc:"));
    const ref = evidence?.match(/doc:[a-f0-9]{32}#L\d+/)?.[0] ?? inputs[0].pages[0][0].id;
    return {
      facts: [{ topic: "cursor", title: "Cursor", tags: [], conclusion: `Document finding ${ref.slice(4, 8)}`,
        scope: "in the supplied fixture", status: "verified", kind: "document", evidence: [ref] }],
      gaps: [],
      ...(work.role === "analyzer" ? {
        reviews: [{ id: digest(`${resolution.conclusion.toLowerCase()}\n${resolution.scope}`).slice(0, 20), verdict: "supported" }],
      } : {}),
    };
  };
  const before = wiki.initialize();
  await assert.rejects(runWorkflow({ wiki, projectId, mode: "build", inputs, worker }), /读取覆盖不足/);
  assert.equal(wiki.head(), before);
  assert.deepEqual(wiki.imports(before, projectId), []);
  assert.ok(workflowReports(wiki.home, projectId).some(report => report.error));
  allowRead = true;
  const report = await runWorkflow({ wiki, projectId, mode: "build", inputs, worker });
  assert.deepEqual([...new Set(report.steps.map(step => step.role))], ["lead", "extractor", "resolver", "analyzer", "organizer"]);
  assert.deepEqual(wiki.read(report.commit!, projectId, "cursor")?.claims.map(claim => claim.kind), ["document", "document", "document"]);
  assert.deepEqual(wiki.imports(report.commit!, projectId).map(entry => entry.source), ["document", "document"]);
  assert.equal(availableDocument(inputs[0].import), true);
  writeFileSync(join(docs, "one.md"), "Revised source.\n");
  assert.equal(availableDocument(inputs[0].import), false);
  const calls = replayCalls;
  assert.equal((await runWorkflow({ wiki, projectId, mode: "build", inputs, worker })).commit, report.commit);
  assert.equal(calls, replayCalls);
});

test("full transcript pages keep late evidence while excluding other branches and explicit omissions", () => {
  const session = loadSession("fixtures/mail-sync-first.jsonl");
  const selected = collectSession(session, "a012", projectId, true);
  const frozen = sessionInput(selected, session.header.timestamp);
  const contents = JSON.stringify(frozen.pages);
  assert.match(contents, /VERY_LONG_TOOL_OUTPUT/);
  assert.doesNotMatch(contents, /DISCARDED_BRANCH_TEXT|OMITTED_TRANSCRIPT_TEXT|REPLACED_TRANSCRIPT_TEXT|sk-testsynthetic/);
  const long = "thread checkpoint ".repeat(5000) + "TAIL_MARKER";
  const big = sessionInput({ ...selected, evidence: [{ id: "pi:long#full", kind: "user", text: long }] });
  assert.ok(big.pages.length > 8);
  assert.equal(big.pages.flat().map(line => line.text).join(""), long);
  const leaf = session.entries.get("a012")!;
  session.entries.set("removed-later", { type: "context_edit", id: "removed-later", parentId: leaf.id,
    timestamp: leaf.timestamp, targetId: "a009", replacement: null });
  assert.ok(!collectSession(session, leaf.id, projectId, true, true).evidence.some(entry => entry.id.endsWith("#a009")));
});

test("global Dreaming only passes sanitized evidence to the global Organizer", async t => {
  const wiki = new Wiki(scratch(t));
  const input = sessionInput(collectSession(loadSession("fixtures/mail-sync-correction.jsonl"), "b003", projectId, true), "2026-12-01");
  const worker: Worker = async work => {
    if (work.role === "lead") return { extract: [], resolve: false, analyze: ["input-1"], organize: ["project", "global"] };
    const content = work.pages.map(page => work.readPage(page.number)).join("\n");
    if (work.role === "organizer") {
      if (content.includes("General cursor rule")) {
        if (content.includes("wiki:")) assert.doesNotMatch(content, /pi:|Zephyr/);
      }
      return noChanges;
    }
    return { facts: [
      { topic: "private-bridge", title: "Zephyr Mail Bridge", tags: ["project"], conclusion: "Fixture account cursor",
        scope: "same account", kind: "observation", status: "verified", evidence: ["pi:test-mail-correction#b003"] },
      { topic: "shared-cursor", title: "General cursor rule", tags: ["cursor"], conclusion: "Commit after successful writes.",
        scope: "workers sharing one cursor", kind: "observation", status: "verified", evidence: ["pi:test-mail-correction#b003"],
        basis: "independent-reproduction" },
    ], gaps: [] };
  };
  const report = await runWorkflow({ wiki, projectId, inputs: [input], mode: "dream", worker, contributeGlobal: true, roots: ["/fixture"] });
  assert.equal(wiki.topics(report.commit!, undefined).length, 1);
  assert.match(wiki.read(report.commit!, undefined, "shared-cursor")!.claims[0].evidence[0], /^wiki:/);
  assert.equal(wiki.read(report.commit!, "other", "private-bridge"), undefined);
  assert.equal(wiki.read(report.commit!, projectId, "private-bridge")?.title, "Zephyr Mail Bridge");
  const rolledBack = wiki.rollbackRun(report.commit!, projectId, report.commit!);
  assert.deepEqual(wiki.topics(rolledBack, undefined), []);
  assert.deepEqual(wiki.topics(rolledBack, projectId), []);
});

test("Organizer rejects impossible replacement graphs, and nightly launch arguments are explicit", () => {
  const topic: Topic = { slug: "one", title: "One", tags: [], claims: [makeClaim("Fact", ["pi:source#one"])] };
  assert.throws(() => organize([topic], { moves: [{ from: "one", to: "one" }] }), /无效页面移动/);
  const launch = nightlyDefinition({ agentDir: "/tmp/Pi A", home: "/tmp/Wiki & Notes", piCommand: "/opt/bin/pi", nodeCommand: "/opt/bin/node" });
  assert.match(launch.plist, /<key>Hour<\/key><integer>1<\/integer>/);
  assert.match(launch.plist, /<string>\/tmp\/Wiki &amp; Notes<\/string>/);
  assert.match(launch.plist, /nightly\.mjs/);
});


test("splitting a page preserves linked replacement history", () => {
  const a = makeClaim("Old statement.", ["pi:old#one"]);
  const b = makeClaim("New statement.", ["pi:new#one"]);
  const original: Topic = { slug: "writer", title: "Writer", tags: [],
    claims: [{ ...a, status: "superseded", replacedBy: b.id }, b] };
  const result = organize([original], { splits: [{ from: "writer", to: "writer-verification", claims: [b.id] }] });
  assert.equal(result.topics[0].claims[0].replacedBy, `writer-verification#${b.id}`);
  assert.deepEqual(result.topics[0].links, ["writer-verification"]);
  assert.deepEqual(result.topics[1].claims[0].evidence, b.evidence);
});
