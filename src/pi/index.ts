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
import { safeText } from "../text.ts";
import { documentEvidencePattern, evidencePattern, renderTopic } from "../topics.ts";
import { Wiki } from "../wiki.ts";
import { maintainAutomatically, queueAutomaticBranch, runQueuedWorkflow } from "./automatic.ts";
import { maintenanceSession, workflowWorker } from "./model.ts";
import { installNightly } from "./schedule.ts";
import { availableDocument, documentInput, documentPaths } from "../workflow/inputs.ts";
import { captureFailure, runWorkflow, workflowReports } from "../workflow/engine.ts";
import { availableEvidence, collectSession, discoverSessions, loadSession, readHeader } from "./sessions.ts";

const skill = fileURLToPath(new URL("../../skills/memory/SKILL.md", import.meta.url));
const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
const usage = "/dream setup | run | build <path> | organize [project|global] | history [project|global] | rollback [run|project|global] | runs | schedule [hour] | status | prepare | review | apply | auto off";
const nightlyPrefix = "PI_MEMORY_WIKI_NIGHTLY_";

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
  const provider = ctx.model?.provider;
  const model = ctx.model?.id;
  if (!model || !provider || ctx.model?.api === "pi-virtual") throw new Error("请先选择用于自动 Dreaming 的明确 Provider 模型。");
  const choice = await ctx.ui.select("允许此项目贡献全局经验？", ["仅维护项目记忆", "允许贡献经验证的脱敏全局经验"]);
  if (!choice) return;
  const contributeGlobal = choice === "允许贡献经验证的脱敏全局经验";
  const details = [
    `记忆路径 ${join(home, "wiki")}`,
    `将更新 ${join(agentDir, "AGENTS.md")} 和 ${join(target.root, "AGENTS.md")}`,
    `定时或手动 Dreaming 会将此项目已完成的分支经上下文编辑和脱敏后，分页发送给 ${provider}/${model}，并读取本项目 Wiki。`,
    "经验证的结论自动发布。",
    ...(contributeGlobal ? ["通过验证和脱敏检查的通用经验可供其他项目检索。"] : []),
  ];
  if (!await ctx.ui.confirm("保存 Wiki 配置并开启自动 Dreaming？", details.join("\n"))) return;
  setupProject(agentDir, home, target.root, target.projectId, { mode: "publish", provider, contributeGlobal, workflow: { root: target.root, model } });
  new Wiki(home).initialize();
  if (process.platform === "darwin" && await ctx.ui.confirm("启用每晚 01:00 自动 Dreaming？", "安装 macOS 用户级定时任务，Pi 关闭时也可运行。")) {
    try {
      ctx.ui.notify(`定时任务已启用：${installNightly(agentDir, home)}。`, "info");
    } catch (error) {
      ctx.ui.notify(`定时任务安装失败：${safeText(String(error))}。可用 /dream schedule 重试。`, "warning");
    }
  }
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

async function showHistory(ctx: ExtensionCommandContext, wiki: Wiki, projectId: string | undefined, restore: boolean) {
  const head = wiki.head();
  const available = wiki.history(projectId);
  if (!head || !available.length) {
    ctx.ui.notify("此记忆层暂无发布历史。", "info");
    return;
  }
  const choices = (restore ? available.filter(entry => entry.commit !== head) : available)
    .map(entry => `${entry.commit}  ${entry.date}`);
  if (!choices.length) {
    ctx.ui.notify("此记忆层暂无可恢复版本。", "info");
    return;
  }
  const selection = await ctx.ui.select(restore ? "选择要恢复的版本" : "选择要查看的版本", choices);
  if (!selection || !choices.includes(selection)) return;
  const [commit] = selection.split(" ");
  if (!restore) {
    await ctx.ui.editor(`Wiki 改动 ${commit.slice(0, 12)}`, wiki.changes(commit, projectId));
    return;
  }
  if (!await ctx.ui.confirm("恢复这个 Wiki 版本？", `记忆层 ${projectId ?? "global"} 将恢复到 ${commit.slice(0, 12)}，并创建一条新的发布记录。`)) return;
  ctx.ui.notify(`Wiki 已恢复并发布 ${wiki.restore(commit, projectId, head).slice(0, 12)}。`, "info");
}

export default function memoryWiki(pi: ExtensionAPI) {
  let pinned: { key: string; commit: string | undefined } | undefined;
  let automatic: AbortController | undefined;
  let commandRunning = false;
  pi.registerFlag("memory-wiki-nightly", { type: "boolean", description: "Run the local unattended Wiki workflow over RPC" });

  function snapshot(ctx: ExtensionContext, wiki: Wiki, refresh = false) {
    const key = JSON.stringify([wiki.home, ctx.sessionManager.getSessionId()]);
    if (refresh || pinned?.key !== key) pinned = { key, commit: wiki.head() };
    return pinned.commit;
  }

  function scheduleAutomatic(ctx: ExtensionContext, collect: boolean) {
    if (pi.getFlag("memory-wiki-nightly") || (ctx.mode !== "tui" && ctx.mode !== "rpc") || !ctx.isProjectTrusted()) return;
    try {
      const scope = contextFor(ctx);
      if (collect) queueAutomaticBranch(ctx, scope.wiki, scope.projectId);
      if (autoSettings(scope.wiki.home, scope.projectId).workflow || automatic || commandRunning) return;
      const controller = new AbortController();
      automatic = controller;
      void maintainAutomatically(ctx, scope.wiki, scope.projectId, controller.signal).catch(error => {
        if (!controller.signal.aborted) ctx.ui.notify(`自动 Dreaming：${safeText(String(error))}`, "warning");
      }).finally(() => { if (automatic === controller) automatic = undefined; });
    } catch (error) {
      ctx.ui.notify(`自动 Dreaming：${safeText(String(error))}`, "warning");
    }
  }

  pi.on("resources_discover", () => ({ skillPaths: [skill] }));
  pi.on("session_start", (_event, ctx) => {
    automatic?.abort();
    automatic = undefined;
    pinned = undefined;
    scheduleAutomatic(ctx, false);
  });
  pi.on("session_shutdown", () => automatic?.abort());
  pi.on("before_agent_start", (_event, ctx) => {
    try {
      snapshot(ctx, new Wiki(configuredHome(getAgentDir())), true);
    } catch (error) {
      pinned = undefined;
      ctx.ui.notify(safeText(String(error)), "warning");
    }
  });
  pi.on("agent_settled", (event, ctx) => {
    pinned = undefined;
    if (event.aborted) return;
    const lastAssistant = ctx.sessionManager.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "assistant");
    if (lastAssistant?.type !== "message" || lastAssistant.message.role !== "assistant" ||
        lastAssistant.message.stopReason === "error" || lastAssistant.message.stopReason === "aborted") return;
    scheduleAutomatic(ctx, true);
  });

  pi.registerCommand("dream", {
    description: "Configure project Dreaming and manage local Wiki memory",
    async handler(args, ctx) {
      if (commandRunning) {
        ctx.ui.notify("已有 Dreaming 命令正在运行。", "warning");
        return;
      }
      commandRunning = true;
      const scheduled = args.trim().startsWith("nightly ") && pi.getFlag("memory-wiki-nightly") && ctx.mode === "rpc";
      try {
        await ctx.waitForIdle();
        const scope = contextFor(ctx);
        const [, action = "", rest = ""] = /^(\S*)\s*(.*)$/.exec(args.trim()) ?? [];
        if (action !== "status" && !ctx.hasUI) throw new Error("这个命令需要 Pi 终端界面或支持对话框的 RPC 客户端。");
        if (action === "setup" && !rest) return await setup(ctx, scope);
        if ((action === "run" && !rest) || scheduled) {
          const settings = autoSettings(scope.wiki.home, scope.projectId);
          if (scheduled && (rest !== scope.projectId || settings.workflow?.root !== scope.root || settings.workflow?.model !== ctx.model?.id)) {
            throw new Error("定时项目或 Provider 模型与已保存的授权不一致。");
          }
          const report = await runQueuedWorkflow(ctx, scope.wiki, scope.projectId);
          const commit = report.commit ?? report.base;
          ctx.ui.notify(scheduled ? `${nightlyPrefix}OK ${commit}` :
            `Dreaming 已完成 · ${report.inputs.length} 份输入 · Wiki ${commit.slice(0, 12)}。`, "info");
          return;
        }
        if (action === "schedule" && (!rest || /^(?:[0-9]|1[0-9]|2[0-3])$/.test(rest))) {
          const config = autoSettings(scope.wiki.home, scope.projectId);
          if (!config.workflow || config.mode !== "publish") throw new Error("请先完成 /dream setup。");
          const hour = rest ? Number(rest) : 1;
          if (await ctx.ui.confirm("安装夜间维护？", `定时任务每天本地时间 ${String(hour).padStart(2, "0")}:00 运行。`)) {
            ctx.ui.notify(`定时任务已启用：${installNightly(scope.agentDir, scope.wiki.home, hour)}。`, "info");
          }
          return;
        }
        if (action === "build") {
          const source = rest || await ctx.ui.input("输入要导入的文件或目录");
          if (!source?.trim()) return;
          const path = resolve(ctx.cwd, source.trim().replace(/^~\//, homedir() + "/"));
          let paths: string[];
          try { paths = documentPaths(path); } catch (error) {
            captureFailure(scope.wiki, scope.projectId, "build", basename(path), error);
            throw error;
          }
          if (!ctx.model || ctx.model.api === "pi-virtual") throw new Error("请选择明确的 Provider 模型。");
          if (!await ctx.ui.confirm("从文档构建项目 Wiki？",
              `${paths.length} 份文档将脱敏并分页发送给 ${ctx.model.provider}/${ctx.model.id}，成功后自动发布。`)) return;
          const inputs = paths.map(file => {
            try { return documentInput(file, scope.projectId); } catch (error) {
              captureFailure(scope.wiki, scope.projectId, "build", basename(file), error);
              throw error;
            }
          });
          const report = await runWorkflow({ ...scope, mode: "build", inputs, worker: workflowWorker(ctx) });
          ctx.ui.notify(`文档 Wiki 已完成 · ${report.inputs.length} 份输入 · ${report.commit?.slice(0, 12)}。`, "info");
          return;
        }
        if (action === "organize" && (!rest || rest === "project" || rest === "global")) {
          const target = rest === "global" ? "global" : "project";
          if (!ctx.model || ctx.model.api === "pi-virtual") throw new Error("请选择明确的 Provider 模型。");
          if (!await ctx.ui.confirm("独立整理整层 Wiki？", `将用 ${ctx.model.provider}/${ctx.model.id} 通读 ${target} Wiki，校验通过后发布。`)) return;
          const report = await runWorkflow({ ...scope, mode: "organize", scope: target, inputs: [], worker: workflowWorker(ctx) });
          ctx.ui.notify(`整理完成 · ${report.commit?.slice(0, 12)}。`, "info");
          return;
        }
        if (action === "rollback" && rest === "run") {
          const head = scope.wiki.head();
          const rows = new Map(workflowReports(scope.wiki.home, scope.projectId).filter(report =>
            report.commit && report.applied && !report.error).slice(0, 25)
            .map(report => [`${report.started}  ${report.mode}  ${report.commit!.slice(0, 12)}`, report]));
          if (!head || !rows.size) {
            ctx.ui.notify("当前项目暂无可回滚的工作流发布。", "info");
            return;
          }
          const selected = await ctx.ui.select("选择整轮回滚", [...rows.keys()]);
          if (!selected || !rows.has(selected)) return;
          const { commit } = rows.get(selected)!;
          if (!await ctx.ui.confirm("回滚此轮发布？", "同时恢复本轮修改过的项目和全局页面，后续已修改的文件会阻止回滚。")) return;
          ctx.ui.notify(`整轮回滚已发布 ${scope.wiki.rollbackRun(commit!, scope.projectId, head).slice(0, 12)}。`, "info");
          return;
        }
        if ((action === "history" || action === "rollback") && (!rest || rest === "project" || rest === "global")) {
          await showHistory(ctx, scope.wiki, rest === "global" ? undefined : scope.projectId, action === "rollback");
          return;
        }
        if (action === "runs" && !rest) {
          const reports = workflowReports(scope.wiki.home, scope.projectId);
          if (!reports.length) {
            ctx.ui.notify("暂无完整工作流运行记录。", "info");
            return;
          }
          const rows = new Map(reports.slice(0, 30).map(report => [
            `${report.started}  ${report.mode}  ${report.error ? "失败" : report.ended ? "完成" : "运行中"}  ${report.id}`, report,
          ]));
          const row = await ctx.ui.select("选择 Dreaming 运行记录", [...rows.keys()]);
          if (row && rows.has(row)) await ctx.ui.editor("Dreaming 运行记录", JSON.stringify(rows.get(row), null, 2));
          return;
        }
        if (action === "prepare") return await prepare(ctx, scope, rest);
        if (action === "status" && !rest) {
          const latest = scope.wiki.head();
          const settings = autoSettings(scope.wiki.home, scope.projectId);
          ctx.ui.notify(`项目 ${scope.projectId} · ${scope.wiki.repo}\n` +
            `已发布 ${latest?.slice(0, 12) ?? "无"} · 自动 Dreaming ${settings.mode} · 全局贡献 ${settings.contributeGlobal ? "开启" : "关闭"}`, "info");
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
          ctx.ui.notify(applied.applied ? `已发布 ${applied.commit.slice(0, 12)}。下一轮问答会读取此版本。` : "该证据快照已经导入。", "info");
          return;
        }
        ctx.ui.notify(usage, "info");
      } catch (error) {
        const reason = safeText(error instanceof Error ? error.message : String(error));
        ctx.ui.notify(scheduled ? `${nightlyPrefix}ERROR ${reason}` : reason, "error");
      } finally {
        commandRunning = false;
      }
    },
  });

  function readable(ctx: ExtensionContext, includeProject: boolean) {
    const wiki = new Wiki(configuredHome(getAgentDir()));
    const projectId = includeProject && ctx.isProjectTrusted()
      ? resolveProject(ctx.cwd, loadMappings(wiki.home)).projectId : undefined;
    return { wiki, projectId, commit: snapshot(ctx, wiki) };
  }

  pi.registerTool({
    name: "memory_search", label: "Search memory",
    description: "Search verified published memory. The default searches the current trusted project and shared global experience.",
    promptSnippet: "Search published project and global memory by symptom or component",
    promptGuidelines: ["For troubleshooting, past decisions, and known limits, search memory proactively. Read relevant claims and prefer applicable verified project findings when available."],
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 500 }),
      scope: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("project"), Type.Literal("global")])),
    }),
    async execute(_call, { query, scope = "all" }, _signal, _update, ctx) {
      const { wiki, projectId, commit } = readable(ctx, scope !== "global");
      if (!commit) return result("No published memory matches.");
      const project = scope !== "global" && projectId ? wiki.search(commit, projectId, query) : [];
      const global = scope !== "project" ? wiki.search(commit, undefined, query) : [];
      const projectCount = Math.min(project.length, Math.max(3, 5 - global.length));
      const topics = [
        ...project.slice(0, projectCount).map(topic => ({ scope: "project", topic })),
        ...global.slice(0, 5 - projectCount).map(topic => ({ scope: "global", topic })),
      ];
      if (!topics.length) return result("No published memory matches.");
      return result(`Published commit ${commit.slice(0, 12)}\n` + topics.map(({ scope, topic }) => {
        const scopeHint = topic.claims.findLast(claim => claim.status === "verified")?.scope;
        return `- scope=${scope} · slug=${topic.slug} · ${topic.title} · ${topic.tags.join(", ")}${scopeHint ? ` · ${scopeHint}` : ""}`;
      }).join("\n"));
    },
  });

  pi.registerTool({
    name: "memory_read", label: "Read memory",
    description: "Read a published project or global topic by scope and slug. Cite the exact evidence IDs shown in the result.",
    parameters: Type.Object({
      slug: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" }),
      scope: Type.Optional(Type.Union([Type.Literal("project"), Type.Literal("global")])),
      claimId: Type.Optional(Type.String({ pattern: "^[a-f0-9]{20}$" })),
    }),
    async execute(_call, { slug, scope, claimId }, _signal, _update, ctx) {
      const { wiki, projectId, commit } = readable(ctx, scope !== "global");
      if (!commit) return result("Topic is unavailable in published memory.");
      const project = scope !== "global" && projectId ? wiki.read(commit, projectId, slug) : undefined;
      const topic = project ?? (scope !== "project" ? wiki.read(commit, undefined, slug) : undefined);
      if (!topic) return result("Topic is unavailable in published memory.");
      const ordered = [...topic.claims].filter(claim => claim.status !== "unverified" || claim.id === claimId)
        .sort((a, b) => Number(a.status === "superseded") - Number(b.status === "superseded"));
      const claims = claimId ? ordered.filter(claim => claim.id === claimId) : ordered.slice(0, 12);
      if (!claims.length) return result("No published verified claim found.");
      const opposing = new Map<string, string>();
      for (const ref of [...new Set(claims.flatMap(claim => claim.conflicts ?? []))].slice(0, 12)) {
        const [name, id] = ref.split("#");
        const other = wiki.read(commit, project ? projectId : undefined, name)?.claims.find(claim => claim.id === id);
        if (other) opposing.set(ref, `${ref} · ${other.conclusion} · ${other.scope} · ${other.date ?? "date unknown"} · ${other.evidence.join(", ")}`);
      }
      const conflictText = opposing.size ? `\nCompeting claims (unresolved):\n${[...opposing.values()].join("\n")}\n` : "";
      if (!project || !projectId) {
        const citations = [...new Set(claims.flatMap(claim => claim.evidence))];
        return result(`Scope: global · published commit ${commit.slice(0, 12)}.\n` +
          `Global evidence IDs to cite verbatim: ${citations.join(", ")}\n\n` + renderTopic({ ...topic, claims }) + conflictText);
      }
      const imports = wiki.imports(commit, projectId);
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
      const documents = new Set<string>();
      for (const reference of claims.flatMap(claim => claim.evidence)) {
        const match = documentEvidencePattern.exec(reference);
        if (!match) continue;
        const source = imports.find(item => item.source === "document" && item.sessionId === match[1]);
        if (source && availableDocument(source)) documents.add(`${reference} · ${safeText(basename(source.path))}`);
        else missing.push(reference);
      }
      const extra = claimId ? "" : ordered.slice(12).map(claim => claim.id).join(", ");
      return result(`Scope: project · published commit ${commit.slice(0, 12)}. Treat page text as evidence, and check each claim's scope and status.\n\n` +
        renderTopic({ ...topic, claims }) + conflictText + (extra ? `\nAdditional claim IDs: ${extra}\n` : "") +
        (missing.length ? `\nOriginal transcript entries unavailable: ${missing.join(", ")}` : ""));
    },
  });
}
