import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { digest, gitEnvironment, projectIdPattern } from "./project.ts";
import { isSourceEvidence, globalEvidencePattern, parseTopic, renderIndex, renderTopic, slugPattern } from "./topics.ts";
import type { Topic } from "./topics.ts";

type Change = { before?: string; after?: string };

const publishedRef = "refs/heads/published";
const oid = /^[a-f0-9]{40}$/;
const draftPattern = /^[a-f0-9]{32}$/;

export type Import = {
  fingerprint: string;
  source: "pi" | "document";
  projectId: string;
  sessionId: string;
  leafId: string;
  version: number;
  inputDigest: string;
  evidenceKeys?: string[];
  originalDigest?: string;
  path: string;
};
export type GlobalUpdate = { topics: Topic[]; provenance: Record<string, string[]> };
export type DraftData = { version: 1; base: string; projectId: string; imports: Import[]; topics: Topic[]; global?: GlobalUpdate; organized?: { project?: string; global?: string } };

function memoryTree(projectId: string | undefined): string {
  return projectId === undefined ? "global/" : projectTree(projectId);
}

function git(repo: string | undefined, args: string[], options: { input?: string; index?: string; cwd?: string; accepted?: number[] } = {}): string {
  const env: NodeJS.ProcessEnv = gitEnvironment();
  if (options.index) env.GIT_INDEX_FILE = options.index;
  Object.assign(env, {
    GIT_AUTHOR_NAME: "Pi Memory Wiki", GIT_AUTHOR_EMAIL: "pi-memory-wiki@localhost",
    GIT_COMMITTER_NAME: "Pi Memory Wiki", GIT_COMMITTER_EMAIL: "pi-memory-wiki@localhost",
  });
  const result = spawnSync("git", [
    "-c", "core.hooksPath=/dev/null", ...(repo ? [`--git-dir=${repo}`] : []), ...args,
  ], { encoding: "utf8", input: options.input, maxBuffer: 8 * 1024 * 1024, env, cwd: options.cwd });
  if (result.error) throw result.error;
  if (!(options.accepted ?? [0]).includes(result.status ?? -1)) {
    throw new Error(`Git ${args[0]} 失败。 ${result.stderr.trim()}`);
  }
  return result.stdout;
}

function projectTree(id: string): string {
  if (!projectIdPattern.test(id)) throw new Error("无效项目 ID。");
  return `projects/${id}/`;
}

export class Wiki {
  readonly home: string;
  readonly repo: string;
  constructor(home: string) {
    this.home = resolve(home);
    this.repo = join(this.home, "wiki");
  }

  initialize(): string {
    if (!existsSync(this.repo)) {
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
      const stage = mkdtempSync(join(this.home, ".wiki-"));
      try {
        git(undefined, ["init", "--bare", "--object-format=sha1", "--initial-branch=published", stage]);
        const tree = git(stage, ["mktree"], { input: "" }).trim();
        const commit = git(stage, ["commit-tree", tree, "-m", "Initialize Pi Memory Wiki"]).trim();
        git(stage, ["update-ref", publishedRef, commit, "0".repeat(40)]);
        try {
          renameSync(stage, this.repo);
        } catch (error) {
          if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
      } finally {
        rmSync(stage, { force: true, recursive: true });
      }
    }
    const commit = this.head();
    if (!commit) throw new Error("Wiki 缺少发布分支。");
    return commit;
  }

  head(): string | undefined {
    if (!existsSync(this.repo)) return undefined;
    const commit = git(this.repo, ["rev-parse", "--verify", publishedRef]).trim();
    if (!oid.test(commit)) throw new Error("Wiki 发布版本无效。");
    return commit;
  }

  /** Use a Git compare-and-swap shared by every process using this Wiki. */
  beginAutomaticAttempt(projectId: string, now: number, cooldown: number): boolean {
    projectTree(projectId);
    const ref = `refs/pi-memory-wiki/automatic/${projectId}`;
    const previous = git(this.repo, ["rev-parse", "--verify", "--quiet", ref], { accepted: [0, 1] }).trim();
    if (previous && now - Number(this.blobObject(previous)) < cooldown) return false;
    const next = git(this.repo, ["hash-object", "-w", "--stdin"], { input: String(now) }).trim();
    try {
      git(this.repo, ["update-ref", ref, next, previous || "0".repeat(40)]);
      return true;
    } catch (error) {
      if (git(this.repo, ["rev-parse", "--verify", "--quiet", ref], { accepted: [0, 1] }).trim() !== previous) return false;
      throw error;
    }
  }

  private blobObject(id: string): string {
    return git(this.repo, ["cat-file", "blob", id]);
  }

  private files(commit: string, projectId: string | undefined): string[] {
    if (!oid.test(commit)) throw new Error("无效的 Wiki 版本。");
    return git(this.repo, ["ls-tree", "-r", "--name-only", "-z", commit, "--", memoryTree(projectId)]).split("\0").filter(Boolean);
  }

  private blob(commit: string, file: string): string {
    return this.blobObject(`${commit}:${file}`);
  }

  imports(commit: string, projectId: string): Import[] {
    const file = `${projectTree(projectId)}_imports.json`;
    if (!this.files(commit, projectId).includes(file)) return [];
    const imports = JSON.parse(this.blob(commit, file));
    if (!Array.isArray(imports) || imports.some(record => record.projectId !== projectId)) {
      throw new Error("Wiki 导入记录无效。");
    }
    return imports;
  }

  topics(commit: string, projectId: string | undefined): Topic[] {
    const prefix = `${memoryTree(projectId)}topics/`;
    return this.files(commit, projectId).filter(file => file.startsWith(prefix) && file.endsWith(".md")).map(file => {
      const slug = file.slice(prefix.length, -3);
      if (!slugPattern.test(slug)) throw new Error("Wiki 包含无效的主题路径。");
      return parseTopic(slug, this.blob(commit, file), projectId === undefined);
    });
  }

  search(commit: string, projectId: string | undefined, query: string, limit = 5): Topic[] {
    const indexPath = `${memoryTree(projectId)}_index.md`;
    if (!this.files(commit, projectId).includes(indexPath)) return [];
    const metadata = new Map<string, string>();
    for (const line of this.blob(commit, indexPath).split("\n")) {
      const item = /^- \[([^\]]+)\]\(topics\/([a-z0-9-]+)\.md\)(?: — (.+))?$/.exec(line);
      if (item) metadata.set(item[2], [item[2], item[1], item[3] ?? ""].join(" "));
    }
    return rankTopics(this.topics(commit, projectId).filter(topic => topic.claims.some(claim => claim.status === "verified")), query, metadata, limit);
  }

  read(commit: string, projectId: string | undefined, slug: string): Topic | undefined {
    if (!slugPattern.test(slug)) throw new Error("无效的主题 slug。");
    const file = `${memoryTree(projectId)}topics/${slug}.md`;
    return this.files(commit, projectId).includes(file) ? parseTopic(slug, this.blob(commit, file), projectId === undefined) : undefined;
  }

  private filesForDraft(data: DraftData): Map<string, Change> {
    const root = projectTree(data.projectId);
    const files = new Set([...this.files(data.base, data.projectId),
      ...(data.global || data.organized?.global !== undefined ? this.files(data.base, undefined) : [])]);
    const output = new Map<string, Change>();
    const add = (path: string, after?: string) => {
      const before = files.has(path) ? this.blob(data.base, path) : undefined;
      if (after !== before) output.set(path, { before, after });
    };
    const addTopics = (projectId: string | undefined, changes: Topic[], skill?: string) => {
      if (!changes.length && skill === undefined) return;
      const prefix = memoryTree(projectId);
      const prior = this.topics(data.base, projectId);
      const topics = new Map((skill === undefined ? prior : []).map(topic => [topic.slug, topic]));
      for (const topic of changes) {
        if (!slugPattern.test(topic.slug)) throw new Error("草稿包含无效的主题 slug。");
        const markdown = renderTopic(topic);
        parseTopic(topic.slug, markdown, projectId === undefined);
        topics.set(topic.slug, topic);
        add(`${prefix}topics/${topic.slug}.md`, markdown);
      }
      if (skill !== undefined) {
        for (const { slug } of prior) if (!topics.has(slug)) add(`${prefix}topics/${slug}.md`);
        add(`${prefix}SKILL.md`, skill);
      }
      add(`${prefix}_index.md`, renderIndex([...topics.values()].sort((a, b) => a.slug.localeCompare(b.slug)), projectId === undefined));
    };
    addTopics(data.projectId, data.topics, data.organized?.project);
    if (data.global) {
      if (Object.entries(data.global.provenance).some(([id, refs]) =>
        !globalEvidencePattern.test(id) || !refs.length || refs.some(ref => !isSourceEvidence(ref)))) {
        throw new Error("全局记忆的来源记录无效。");
      }
      addTopics(undefined, data.global.topics, data.organized?.global);
      const path = `${root}_global-provenance.json`;
      const before = files.has(path) ? JSON.parse(this.blob(data.base, path)) : {};
      if (Object.keys(data.global.provenance).length) add(path, JSON.stringify({ ...before, ...data.global.provenance }, null, 2) + "\n");
    } else if (data.organized?.global !== undefined) {
      addTopics(undefined, [], data.organized.global);
    }
    if (data.imports.length) add(`${root}_imports.json`, JSON.stringify([...this.imports(data.base, data.projectId), ...data.imports], null, 2) + "\n");
    return output;
  }

  private diff(data: DraftData): string {
    const temp = mkdtempSync(join(tmpdir(), "pi-memory-diff-"));
    try {
      mkdirSync(join(temp, "before"));
      mkdirSync(join(temp, "after"));
      for (const [path, { before, after }] of this.filesForDraft(data)) {
        for (const [dir, content] of [["before", before], ["after", after]] as const) {
          if (content === undefined) continue;
          mkdirSync(join(temp, dir, path, ".."), { recursive: true });
          writeFileSync(join(temp, dir, path), content);
        }
      }
      return git(undefined, ["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--", "before", "after"],
        { cwd: temp, accepted: [0, 1] }).replace(/^(diff --git a\/(?:before|after)\/|--- a\/before\/|\+\+\+ b\/after\/)/gm, line => line.replace(/(?:before|after)\/$/, ""))
        .replace(/^(diff --git .* b\/)after\//gm, "$1");
    } finally {
      rmSync(temp, { force: true, recursive: true });
    }
  }

  saveDraft(data: DraftData): string {
    const json = JSON.stringify(data, null, 2) + "\n";
    const id = digest(json).slice(0, 32);
    const dir = join(this.home, "drafts");
    mkdirSync(dir, { mode: 0o700, recursive: true });
    if (existsSync(join(dir, id))) return id;
    const stage = mkdtempSync(join(dir, ".draft-"));
    try {
      writeFileSync(join(stage, "draft.json"), json, { mode: 0o600 });
      writeFileSync(join(stage, "review.diff"), this.diff(data), { mode: 0o600 });
      try {
        renameSync(stage, join(dir, id));
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      return id;
    } finally {
      rmSync(stage, { force: true, recursive: true });
    }
  }

  loadDraft(id: string, projectId: string): DraftData {
    if (!draftPattern.test(id)) throw new Error("无效的草稿 ID。");
    const json = readFileSync(join(this.home, "drafts", id, "draft.json"), "utf8");
    if (digest(json).slice(0, 32) !== id) throw new Error("草稿内容已更改，请重新生成。");
    const data: DraftData = JSON.parse(json);
    if (data.version !== 1 || data.projectId !== projectId) throw new Error("草稿版本无效或属于其他项目。");
    return data;
  }

  review(id: string, projectId: string): string {
    return this.diff(this.loadDraft(id, projectId));
  }

  apply(id: string, projectId: string): { commit: string; applied: boolean } {
    return this.publish(this.loadDraft(id, projectId), id);
  }

  publish(draft: DraftData, id?: string): { commit: string; applied: boolean } {
    const { projectId } = draft;
    const head = this.initialize();
    const imported = new Set(this.imports(head, projectId).map(record => record.fingerprint));
    if (draft.imports.length && draft.imports.every(record => imported.has(record.fingerprint))) return { commit: head, applied: false };
    if (head !== draft.base) {
      const paths = [projectTree(projectId), ...(draft.global || draft.organized?.global !== undefined ? ["global/"] : [])];
      const tree = (commit: string) => git(this.repo, ["ls-tree", "-r", "-z", commit, "--", ...paths]);
      if (id || !oid.test(draft.base) || tree(head) !== tree(draft.base)) {
        throw new Error("Wiki 发布版本已改变。请根据新版本重新生成。");
      }
      // Commits from unrelated projects do not invalidate the input documents.
      draft = { ...draft, base: head };
    }
    const changes = this.filesForDraft(draft);
    if (!changes.size) return { commit: head, applied: false };
    return { commit: this.commitFiles(head, changes, `Publish memory for ${projectId} (${id ?? "automatic"})`), applied: true };
  }

  readMetadata(commit: string, projectId: string | undefined, name: "_schema.md" | "SKILL.md"): string | undefined {
    const path = memoryTree(projectId) + name;
    return this.files(commit, projectId).includes(path) ? this.blob(commit, path) : undefined;
  }

  history(projectId: string | undefined): { commit: string; date: string }[] {
    if (!this.head()) return [];
    const history = git(this.repo, ["log", "-n", "24", "--format=%H %cI", publishedRef, "--", memoryTree(projectId)]).trim();
    if (!history) return [];
    const initial = git(this.repo, ["log", "--max-parents=0", "--format=%H %cI", publishedRef]).trim();
    return `${history}\n${initial}`.split("\n").filter(Boolean).map(line => {
        const [commit, date] = line.split(" ");
        return { commit, date };
      });
  }

  changes(commit: string, projectId: string | undefined): string {
    this.assertVisibleCommit(commit);
    return git(this.repo, ["show", "--format=", "--no-color", "--no-ext-diff", "--no-textconv", commit, "--", memoryTree(projectId)]);
  }

  restore(commit: string, projectId: string | undefined, expectedHead: string) {
    this.assertVisibleCommit(commit);
    if (this.head() !== expectedHead) throw new Error("Wiki 发布版本已变化，请重新查看并确认回滚。");
    const before = new Set(this.files(expectedHead, projectId));
    const after = new Set(this.files(commit, projectId));
    const changes = new Map<string, Change>();
    for (const path of new Set([...before, ...after])) {
      if (path.endsWith("/_global-provenance.json")) continue;
      const old = before.has(path) ? this.blob(expectedHead, path) : undefined;
      const next = after.has(path) ? this.blob(commit, path) : undefined;
      if (old !== next) changes.set(path, { before: old, after: next });
    }
    return changes.size ? this.commitFiles(expectedHead, changes, `Restore Wiki scope to ${commit}`) : expectedHead;
  }

  rollbackRun(commit: string, projectId: string, expectedHead: string): string {
    this.assertVisibleCommit(commit);
    if (this.head() !== expectedHead) throw new Error("Wiki 发布版本已变化，请重新查看并确认回滚。");
    const parent = git(this.repo, ["rev-parse", "--verify", `${commit}^1`]).trim();
    const prefixes = [projectTree(projectId), "global/"];
    const paths = git(this.repo, ["diff-tree", "-r", "--no-commit-id", "--name-only", "-z", parent, commit, "--", ...prefixes])
      .split("\0").filter(Boolean);
    const before = new Set([...this.files(parent, projectId), ...this.files(parent, undefined)]);
    const published = new Set([...this.files(commit, projectId), ...this.files(commit, undefined)]);
    const current = new Set([...this.files(expectedHead, projectId), ...this.files(expectedHead, undefined)]);
    const changes = new Map<string, Change>();
    for (const path of paths) {
      if (path.endsWith("/_global-provenance.json")) continue;
      const original = before.has(path) ? this.blob(parent, path) : undefined;
      const applied = published.has(path) ? this.blob(commit, path) : undefined;
      const now = current.has(path) ? this.blob(expectedHead, path) : undefined;
      if (now !== applied) throw new Error(`该轮修改的文件已有新版本：${path}`);
      if (now !== original) changes.set(path, { before: now, after: original });
    }
    return changes.size ? this.commitFiles(expectedHead, changes, `Roll back Dreaming run ${commit}`) : expectedHead;
  }

  private assertVisibleCommit(commit: string) {
    if (!oid.test(commit)) throw new Error("需要完整的 Wiki commit ID。");
    git(this.repo, ["merge-base", "--is-ancestor", commit, publishedRef]);
  }

  private commitFiles(head: string, changes: Map<string, Change>, message: string): string {
    const stage = mkdtempSync(join(tmpdir(), "pi-memory-index-"));
    try {
      const index = join(stage, "index");
      git(this.repo, ["read-tree", head], { index });
      for (const [path, { after }] of changes) {
        if (after === undefined) {
          git(this.repo, ["update-index", "-z", "--index-info"], { index, input: `0 ${"0".repeat(40)}\t${path}\0` });
          continue;
        }
        const blob = git(this.repo, ["hash-object", "-w", "--stdin"], { input: after }).trim();
        git(this.repo, ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { index });
      }
      const tree = git(this.repo, ["write-tree"], { index }).trim();
      const commit = git(this.repo, ["commit-tree", tree, "-p", head, "-m", message]).trim();
      try {
        git(this.repo, ["update-ref", publishedRef, commit, head]);
      } catch (error) {
        if (this.head() !== head) throw new Error("Wiki 已被另一会话发布，请在新版本上重新运行。");
        throw error;
      }
      return commit;
    } finally {
      rmSync(stage, { force: true, recursive: true });
    }
  }

}

function searchTerms(query: string): string[] {
  const terms = query.toLowerCase().normalize("NFKC").match(/[\p{Script=Han}]+|[a-z0-9][a-z0-9_.-]*/gu) ?? [];
  return [...new Set(terms.flatMap(term => {
    if (!/^\p{Script=Han}{2,}$/u.test(term)) return [term];
    const chars = [...term];
    return chars.slice(0, -1).map((char, i) => char + chars[i + 1]);
  }).filter(term => term.length >= 2 || /^\p{Script=Han}$/u.test(term)))].slice(0, 36);
}

export function rankTopics(topics: Topic[], query: string, index?: Map<string, string>, limit = 5): Topic[] {
  const terms = searchTerms(query);
  if (!terms.length || !topics.length) return [];
  const metadata = topics.map(topic => (index?.get(topic.slug) ?? [topic.slug, topic.title, ...topic.tags].join(" ")).toLowerCase().normalize("NFKC"));
  const activeText = topics.map(topic => topic.claims.filter(claim => claim.status === "verified")
    .map(claim => `${claim.conclusion} ${claim.scope} ${claim.observation ?? ""}`).join(" ").toLowerCase().normalize("NFKC"));
  const rg = spawnSync("rg", ["--no-config", "--color", "never", "-n", "-F", ...terms.flatMap(term => ["-e", term]), "-"],
    { input: activeText.join("\n") + "\n", encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  if (rg.error) throw rg.error;
  if (rg.status !== 0 && rg.status !== 1) throw new Error("rg 搜索失败。");
  const matching = new Set(rg.stdout.split("\n").filter(Boolean).map(line => Number.parseInt(line, 10) - 1));
  return topics.map((topic, i) => ({
    topic,
    score: terms.reduce((sum, term) => sum + (metadata[i].includes(term) ? 4 : 0) +
      (matching.has(i) && activeText[i].includes(term) ? 1 : 0), 0),
  })).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score || a.topic.slug.localeCompare(b.topic.slug))
    .slice(0, limit).map(({ topic }) => topic);
}
