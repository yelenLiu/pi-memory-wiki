import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { generateDraft, prepareInput, promoteGlobal, verifiedChanges } from "../dreaming.ts";
import { loadMappings, resolveProject } from "../project.ts";
import { autoDirectory, autoSettings, readJson } from "../settings.ts";
import type { Wiki } from "../wiki.ts";
import { safeText } from "../text.ts";
import { maintenanceSession } from "./model.ts";
import { collectSession, loadSession } from "./sessions.ts";

type Pending = { path: string; sessionId: string; leafId: string; queuedAt: number };
const day = 24 * 60 * 60 * 1000;

function createOnce(file: string, text = "") {
  try {
    writeFileSync(file, text, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/** Store pointers to completed branches, including turns that settle while maintenance is running. */
export function queueAutomaticBranch(ctx: Pick<ExtensionContext, "sessionManager">, wiki: Wiki, projectId: string): boolean {
  const config = autoSettings(wiki.home, projectId);
  if (config.mode === "off") return false;
  const manager = ctx.sessionManager;
  const path = manager.getSessionFile();
  const leafId = manager.getLeafId();
  if (!path || !leafId) return false;
  const current = loadSession(path);
  if (current.header.id !== manager.getSessionId() || !current.entries.has(leafId) ||
      resolveProject(current.header.cwd, loadMappings(wiki.home)).projectId !== projectId) return false;
  const queue = join(autoDirectory(wiki.home, projectId), "queue");
  mkdirSync(queue, { recursive: true, mode: 0o700 });
  const record: Pending = { path: current.path, sessionId: current.header.id, leafId, queuedAt: Date.now() };
  createOnce(join(queue, `${record.sessionId}#${leafId}.json`), JSON.stringify(record));
  return true;
}

export async function maintainAutomatically(ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "ui">, wiki: Wiki, projectId: string, signal: AbortSignal) {
  const config = autoSettings(wiki.home, projectId);
  if (config.mode === "off" || !ctx.model || ctx.model.provider !== config.provider || ctx.model.api === "pi-virtual") return;
  const queue = join(autoDirectory(wiki.home, projectId), "queue");
  if (!existsSync(queue)) return;
  const pending = readdirSync(queue).filter(file => file.endsWith(".json")).flatMap(file => {
    try {
      const entry = readJson<Pending>(join(queue, file));
      return entry ? [{ file, entry }] : [];
    } catch {
      return [];
    }
  }).sort((a, b) => a.entry.queuedAt - b.entry.queuedAt);
  const bySession = new Map<string, typeof pending>();
  for (const item of pending) {
    const group = bySession.get(item.entry.sessionId) ?? [];
    group.push(item);
    bySession.set(item.entry.sessionId, group);
  }

  const mappings = loadMappings(wiki.home);
  const sources = [];
  const roots = new Set<string>();
  const processed: string[] = [];
  for (const group of [...bySession.values()].slice(0, 3)) {
    const { entry } = group.at(-1)!;
    try {
      const session = loadSession(entry.path);
      const resolved = resolveProject(session.header.cwd, mappings);
      if (session.header.id !== entry.sessionId || resolved.projectId !== projectId) {
        for (const item of group) rmSync(join(queue, item.file), { force: true });
        continue;
      }
      sources.push(collectSession(session, entry.leafId, projectId));
      roots.add(resolved.root);
      // Older branches remain queued unless they are ancestors of the selected snapshot.
      const ancestors = new Set<string>();
      for (let row = session.entries.get(entry.leafId); row; row = row.parentId ? session.entries.get(row.parentId) : undefined) {
        ancestors.add(row.id);
      }
      processed.push(...group.filter(item => ancestors.has(item.entry.leafId)).map(item => item.file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        for (const item of group) rmSync(join(queue, item.file), { force: true });
      }
      ctx.ui.notify(`自动 Dreaming 无法读取会话 ${entry.sessionId}。`, "warning");
    }
  }
  if (!sources.length || signal.aborted) return;
  const input = prepareInput(wiki, projectId, sources);
  if (input.imports.length && input.hasNewVerification) {
    if (!wiki.beginAutomaticAttempt(projectId, Date.now(), day)) return;
    const authorized = (global = false) => {
      const latest = autoSettings(wiki.home, projectId);
      return !signal.aborted && latest.mode === config.mode && latest.provider === config.provider &&
        (!global || latest.contributeGlobal === true);
    };
    const ask = (global = false) => {
      const model = maintenanceSession(ctx, signal);
      return async (prompt: string) => {
        if (!authorized(global)) throw new Error("自动 Dreaming 的授权已改变。");
        return model(prompt);
      };
    };
    const draft = await generateDraft(input, ask(), async () => authorized());
    if (!draft || !authorized()) return;
    if (config.mode === "draft") {
      // Preserve a v0.1 installer's explicit consent until that project runs setup again.
      const id = wiki.saveDraft(draft);
      ctx.ui.notify(`自动 Dreaming 草稿 ${id}。可用 /dream review ${id} 查看。`, "info");
    } else {
      const { publishable, pending } = verifiedChanges(draft, input.topics);
      if (pending) wiki.saveDraft(draft);
      if (config.contributeGlobal && authorized(true)) {
        try {
          const global = await promoteGlobal(wiki, input, ask(true), [...roots]);
          if (global && authorized(true)) publishable.global = global;
        } catch (error) {
          if (authorized(true)) ctx.ui.notify(`本次全局归纳未通过校验。项目更新继续处理。 ${safeText(String(error))}`, "warning");
        }
      }
      if (!authorized() || (publishable.global && !authorized(true))) return;
      wiki.publish(publishable);
    }
  }
  for (const file of processed) rmSync(join(queue, file), { force: true });
}
