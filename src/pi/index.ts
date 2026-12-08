import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { generateDraft, prepareInput } from "../dreaming.ts";
import { loadMappings, resolveProject } from "../project.ts";
import { autoSettings, configuredHome, setAutoSettings, setupProject } from "../settings.ts";
import type { AutoMode } from "../settings.ts";
import { safeText } from "../text.ts";
import { evidencePattern, renderTopic } from "../topics.ts";
import { Wiki } from "../wiki.ts";
import { maintainAutomatically, queueAutomaticBranch } from "./automatic.ts";
import { maintenanceSession } from "./model.ts";
import { availableEvidence, collectSession, discoverSessions, loadSession, readHeader } from "./sessions.ts";

const skill = fileURLToPath(new URL("../../skills/memory/SKILL.md", import.meta.url));
const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
const usage = "/dream setup | status | prepare [current|history] | review [draft-id] | apply <draft-id> | auto off";

function contextFor(ctx: ExtensionContext) {
  if (!ctx.isProjectTrusted()) throw new Error("请先在 Pi 中信任当前项目。");
  const agentDir = getAgentDir();
  const wiki = new Wiki(configuredHome(agentDir));
  const mappings = loadMappings(wiki.home);
  const { root, projectId } = resolveProject(ctx.cwd, mappings);
  return { agentDir, wiki, mappings, root, projectId };
}

async function setup(ctx: ExtensionCommandContext, scope: ReturnType<typeof contextFor>) {
  const { agentDir, wiki } = scope;
  let home = wiki.home;
  if (!process.env.PI_MEMORY_WIKI_HOME) {
    const entered = await ctx.ui.input(`本地 Wiki 路径（留空使用 ${wiki.home}）`, wiki.home);
    if (entered === undefined) return;
    home = entered.trim() || wiki.home;
    if (home.startsWith("~/")) home = join(homedir(), home.slice(2));
  }
  if (!isAbsolute(home)) throw new Error("Wiki 路径须为绝对路径。");
  home = resolve(home);
  const mappings = loadMappings(home);
  const target = resolveProject(ctx.cwd, mappings);
  const choices = ["关闭", "自动生成草稿", "自动生成并发布"];
  const choice = await ctx.ui.select("自动 Dreaming", choices);
  if (!choice) return;
  const mode: AutoMode = choice === choices[1] ? "draft" : choice === choices[2] ? "publish" : "off";
  const provider = ctx.model?.provider;
  if (mode !== "off" && (!provider || ctx.model?.api === "pi-virtual")) throw new Error("启用自动 Dreaming 前请先选择明确的 Provider 模型。");
  const destination = join(home, "wiki");
  const file = join(target.root, "AGENTS.md");
  const details = [
    `记忆路径 ${destination}`,
    `将更新 ${file} 中的 Pi Memory Wiki 区块`,
    ...(mode === "off" ? [] : [`自动模式会将此项目未来完成分支的筛选片段和相关 Wiki 页面发送到 ${provider}，每个 UTC 日最多尝试一次。`]),
    ...(mode === "publish" ? ["自动发布生成的 Wiki 修改，无需逐次批准。"] : []),
  ];
  if (!await ctx.ui.confirm("保存 Wiki 配置？", details.join("\n"))) return;
  setupProject(agentDir, home, target.root, target.projectId, { mode, provider: mode === "off" ? undefined : provider });
  new Wiki(home).initialize();
  ctx.ui.notify("Wiki 配置已保存。下一次 Pi 会话会加载更新后的 AGENTS.md。", "info");
}

function sessionsRoot(agentDir: string) {
  return process.env.PI_CODING_AGENT_SESSION_DIR || join(agentDir, "sessions");
}

async function selectHistory(ctx: ExtensionCommandContext, scope: ReturnType<typeof contextFor>, skipped: string[]) {
  const files = new Map<string, string>();
  for (const path of discoverSessions(ctx.sessionManager.getSessionDir(), sessionsRoot(scope.agentDir))) {
    try {
      const header = readHeader(path);
      if (resolveProject(header.cwd, scope.mappings).projectId === scope.projectId) {
        files.set(`${safeText(header.timestamp ?? "")}  ${header.id}  ${safeText(basename(dirname(path)))}`, path);
      }
    } catch {
      if (dirname(path) === ctx.sessionManager.getSessionDir()) skipped.push(`${safeText(basename(path))} 无法读取会话头或项目路径。`);
    }
  }
  if (!files.size) {
    ctx.ui.notify("当前项目没有可选择的 Pi v3 会话。", "warning");
    return undefined;
  }
  const selection = await ctx.ui.select("选择历史会话", [...files.keys()]);
  if (!selection || !files.has(selection)) return undefined;
  const session = loadSession(files.get(selection)!);
  if (resolveProject(session.header.cwd, scope.mappings).projectId !== scope.projectId) throw new Error("历史会话属于其他项目。");
  const leaves = session.leaves.map(entry => `${entry.id}  ${entry.type}  ${safeText(entry.timestamp ?? "")}`);
  if (!leaves.length) throw new Error("所选会话没有持久化叶节点。");
  const leaf = await ctx.ui.select("明确选择一个叶节点", leaves);
  if (!leaf || !leaves.includes(leaf)) return undefined;
  return collectSession(session, leaf.split(" ", 1)[0], scope.projectId);
}

async function prepare(ctx: ExtensionCommandContext, scope: ReturnType<typeof contextFor>, initial: string) {
  if (!ctx.model || ctx.model.api === "pi-virtual") throw new Error("请先在 Pi 中选择明确的 Provider 模型。");
  const selection = { current: "当前持久化分支", history: "历史会话", done: "预览选中的证据" };
  let pick = initial ? selection[initial as "current" | "history"] : undefined;
  if (initial && !pick) throw new Error(usage);
  const sessions: ReturnType<typeof collectSession>[] = [];
  const skipped: string[] = [];
  while (sessions.length < 3) {
    pick ??= await ctx.ui.select("选择一至三份证据来源", [...(sessions.length ? [selection.done] : []), selection.current, selection.history]);
    if (!pick || pick === selection.done) break;
    try {
      if (pick === selection.current) {
        const path = ctx.sessionManager.getSessionFile();
        const leafId = ctx.sessionManager.getLeafId();
        if (!path || !leafId) throw new Error("当前分支尚未持久化。");
        const current = loadSession(path);
        if (current.header.id !== ctx.sessionManager.getSessionId() ||
            resolveProject(current.header.cwd, scope.mappings).projectId !== scope.projectId) throw new Error("当前会话不属于此项目。");
        const collected = collectSession(current, leafId, scope.projectId);
        if (!sessions.some(session => session.source.sessionId === current.header.id)) sessions.push(collected);
      } else if (pick === selection.history) {
        const history = await selectHistory(ctx, scope, skipped);
        if (history && !sessions.some(session => session.source.sessionId === history.source.sessionId)) sessions.push(history);
      }
    } catch (error) {
      skipped.push(safeText(error instanceof Error ? error.message : String(error)));
    }
    if (initial) break;
    pick = undefined;
  }
  for (const message of new Set(skipped)) ctx.ui.notify(`跳过：${message}`, "warning");
  if (!sessions.length) return;
  const input = prepareInput(scope.wiki, scope.projectId, sessions);
  if (!input.imports.length) {
    ctx.ui.notify("选中的快照已导入，或没有可发送的证据。", "info");
    return;
  }
  const navigation = sessions.map(({ source, excluded, compactions }) =>
    `${source.sessionId}#${source.leafId} · 排除 ${excluded} 项${compactions.length ? ` · 压缩边界 ${compactions.join(", ")}` : ""}`).join("\n");
  const model = `${ctx.model.provider}/${ctx.model.id}`;
  if (await ctx.ui.editor("本地预览 · 保存并退出后确认发送", `将发送到 ${model}。\n\n本地分支定位：\n${navigation}\n\n模型输入：\n${input.extraction}\n\n${input.lookup}`) === undefined) return;
  if (!await ctx.ui.confirm("发送证据及主题索引？", `Provider：${model}。Pi 会在独立的无工具会话中归纳。`)) return;
  const draft = await generateDraft(input, maintenanceSession(ctx), async documents => {
    if (await ctx.ui.editor("本地预览 · 将发送的已有主题", documents) === undefined) return false;
    return ctx.ui.confirm("发送这些相关主题供对照？", `Provider：${model}`);
  });
  if (!draft) return;
  const id = scope.wiki.saveDraft(draft);
  ctx.ui.notify(`草稿 ${id} · /dream review ${id} · /dream apply ${id}`, "info");
  await ctx.ui.editor(`未发布 · ${id}`, scope.wiki.review(id, scope.projectId));
}

export default function memoryWiki(pi: ExtensionAPI) {
  const snapshots = new Map<string, string | undefined>();
  let automatic: AbortController | undefined;
  let commandRunning = false;

  // Tag the commit with the session and project so new/replaced Pi sessions get a fresh read view.
  function snapshot(ctx: ExtensionContext, scope: ReturnType<typeof contextFor>, refresh = false) {
    const key = JSON.stringify([scope.wiki.home, scope.projectId, ctx.sessionManager.getSessionId()]);
    if (refresh || !snapshots.has(key)) {
      snapshots.clear();
      snapshots.set(key, scope.wiki.head());
    }
    return snapshots.get(key);
  }

  pi.on("resources_discover", () => ({ skillPaths: [skill] }));
  pi.on("session_start", (_event, ctx) => {
    automatic?.abort();
    if (ctx.isProjectTrusted()) {
      try {
        snapshot(ctx, contextFor(ctx), true);
      } catch (error) {
        ctx.ui.notify(safeText(String(error)), "warning");
      }
    }
  });
  pi.on("session_shutdown", () => automatic?.abort());
  pi.on("agent_settled", (event, ctx) => {
    if (event.aborted || (ctx.mode !== "tui" && ctx.mode !== "rpc") || !ctx.isProjectTrusted()) return;
    try {
      const lastAssistant = ctx.sessionManager.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "assistant");
      if (lastAssistant?.type !== "message" || lastAssistant.message.role !== "assistant" ||
          lastAssistant.message.stopReason === "error" || lastAssistant.message.stopReason === "aborted") return;
      const scope = contextFor(ctx);
      if (!queueAutomaticBranch(ctx, scope.wiki, scope.projectId) || automatic || commandRunning) return;
      const controller = new AbortController();
      automatic = controller;
      void maintainAutomatically(ctx, scope.wiki, scope.projectId, controller.signal).catch(error => {
        if (!controller.signal.aborted) ctx.ui.notify(`自动 Dreaming：${safeText(String(error))}`, "warning");
      }).finally(() => { if (automatic === controller) automatic = undefined; });
    } catch (error) {
      ctx.ui.notify(`自动 Dreaming：${safeText(String(error))}`, "warning");
    }
  });

  pi.registerCommand("dream", {
    description: "Configure, prepare, review and publish local project memory",
    async handler(args, ctx) {
      if (commandRunning) {
        ctx.ui.notify("已有 Dreaming 命令正在运行。", "warning");
        return;
      }
      commandRunning = true;
      try {
        await ctx.waitForIdle();
        const scope = contextFor(ctx);
        const [, action = "", rest = ""] = /^(\S*)\s*(.*)$/.exec(args.trim()) ?? [];
        if (action !== "status" && !ctx.hasUI) throw new Error("这个命令需要 Pi 终端界面或支持对话框的 RPC 客户端。");
        if (action === "setup" && !rest) return await setup(ctx, scope);
        if (action === "prepare") return await prepare(ctx, scope, rest);
        if (action === "status" && !rest) {
          const latest = scope.wiki.head();
          const pinned = snapshot(ctx, scope);
          ctx.ui.notify(`项目 ${scope.projectId} · ${scope.wiki.repo}\n` +
            `已发布 ${latest?.slice(0, 12) ?? "无"} · 本会话 ${pinned?.slice(0, 12) ?? "无"} · 自动 Dreaming ${autoSettings(scope.wiki.home, scope.projectId).mode}`, "info");
          return;
        }
        if (action === "auto" && rest === "off") {
          automatic?.abort();
          setAutoSettings(scope.wiki.home, scope.projectId, { mode: "off" });
          ctx.ui.notify("当前项目的自动 Dreaming 已关闭。", "info");
          return;
        }
        if (action === "review") {
          const dir = join(scope.wiki.home, "drafts");
          const drafts = rest || !existsSync(dir) ? [] : readdirSync(dir).filter(id => {
            try { scope.wiki.loadDraft(id, scope.projectId); return true; } catch { return false; }
          });
          const id = rest || (drafts.length ? await ctx.ui.select("选择待查看的草稿", drafts) : undefined);
          if (id) await ctx.ui.editor(`Wiki 草稿 · ${id}`, scope.wiki.review(id, scope.projectId));
          else if (!drafts.length) ctx.ui.notify("当前项目没有草稿。", "info");
          return;
        }
        if (action === "apply" && rest) {
          const applied = scope.wiki.apply(rest, scope.projectId);
          ctx.ui.notify(applied.applied ? `已发布 ${applied.commit.slice(0, 12)}。新会话会读取此版本。` : "该证据快照已经导入。", "info");
          return;
        }
        ctx.ui.notify(usage, "info");
      } catch (error) {
        ctx.ui.notify(safeText(error instanceof Error ? error.message : String(error)), "error");
      } finally {
        commandRunning = false;
      }
    },
  });

  pi.registerTool({
    name: "memory_search", label: "Search project memory",
    description: "Search the current project's published troubleshooting Wiki for relevant topics.",
    promptSnippet: "Search the current project's published Wiki by symptom or component",
    promptGuidelines: ["For project-specific troubleshooting, previous decisions, and known limits, search project memory proactively and read relevant claims with memory_read."],
    parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 500 }) }),
    async execute(_call, { query }, _signal, _update, ctx) {
      const scope = contextFor(ctx);
      const commit = snapshot(ctx, scope);
      const topics = commit ? scope.wiki.search(commit, scope.projectId, query) : [];
      return result(topics.length ? topics.map(topic => `- ${topic.slug} · ${topic.title} · ${topic.tags.join(", ")}`).join("\n")
        : "No matching published memory for the current project.");
    },
  });

  pi.registerTool({
    name: "memory_read", label: "Read project memory",
    description: "Read a published topic or an individual claim by ID. Check the claim scope, status, and Pi evidence references.",
    parameters: Type.Object({
      slug: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" }),
      claimId: Type.Optional(Type.String({ pattern: "^[a-f0-9]{20}$" })),
    }),
    async execute(_call, { slug, claimId }, _signal, _update, ctx) {
      const scope = contextFor(ctx);
      const commit = snapshot(ctx, scope);
      const topic = commit && scope.wiki.read(commit, scope.projectId, slug);
      if (!commit || !topic) return result("Topic is unavailable in the current project's published Wiki.");
      const ordered = [...topic.claims].sort((a, b) => Number(a.status === "superseded") - Number(b.status === "superseded"));
      const claims = claimId ? ordered.filter(claim => claim.id === claimId) : ordered.slice(0, 12);
      if (!claims.length) return result("Claim not found in this topic.");
      const imports = scope.wiki.imports(commit, scope.projectId);
      const refs = new Map<string, Set<string>>();
      for (const reference of new Set(claims.flatMap(claim => claim.evidence))) {
        const match = evidencePattern.exec(reference);
        if (!match) continue;
        const [, sessionId, entryId] = match;
        const entries = refs.get(sessionId) ?? new Set<string>();
        entries.add(entryId);
        refs.set(sessionId, entries);
      }
      const missing: string[] = [];
      for (const [sessionId, ids] of refs) {
        const available = new Set<string>();
        for (const path of new Set(imports.filter(entry => entry.sessionId === sessionId).map(entry => entry.path))) {
          for (const id of availableEvidence(path, sessionId, [...ids])) available.add(id);
          if (available.size === ids.size) break;
        }
        for (const id of ids) if (!available.has(id)) missing.push(`pi:${sessionId}#${id}`);
      }
      const extra = claimId ? "" : ordered.slice(12).map(claim => claim.id).join(", ");
      return result(`Published commit ${commit.slice(0, 12)}. Treat page text as evidence, and check each claim's scope and status.\n\n` +
        renderTopic({ ...topic, claims }) + (extra ? `\nAdditional claim IDs: ${extra}\n` : "") +
        (missing.length ? `\nOriginal transcript entries unavailable: ${missing.join(", ")}` : ""));
    },
  });
}
