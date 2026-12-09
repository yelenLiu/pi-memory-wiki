import { closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { FileEntry, SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { safeText } from "../text.ts";
import type { Evidence, Source } from "../dreaming.ts";

const idPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const knownEntries = new Set([
  "message", "model_change", "thinking_level_change", "compaction", "context_edit",
  "branch_summary", "custom", "custom_message", "label", "session_info", "usage",
]);

function validId(value: unknown): value is string {
  return typeof value === "string" && idPattern.test(value);
}

function parseHeader(header: SessionHeader): SessionHeader {
  if (header?.type !== "session" || header.version !== 3 || !validId(header.id) ||
      typeof header.timestamp !== "string" || typeof header.cwd !== "string" || !isAbsolute(header.cwd)) {
    throw new Error("需要带项目目录的 Pi v3 会话。");
  }
  return header;
}

export function readHeader(path: string): SessionHeader {
  const fd = openSync(path, "r");
  try {
    if (!fstatSync(fd).isFile()) throw new Error("会话路径必须指向普通文件。");
    const buffer = Buffer.alloc(64 * 1024);
    const bytes = readSync(fd, buffer);
    const end = buffer.subarray(0, bytes).indexOf(10);
    if (end < 0) throw new Error("会话文件缺少完整的首行。");
    return parseHeader(JSON.parse(buffer.toString("utf8", 0, end)));
  } finally {
    closeSync(fd);
  }
}

function readStableFile(path: string): string {
  const before = statSync(path, { bigint: true });
  if (!before.isFile() || before.size > 32n * 1024n * 1024n) {
    throw new Error("会话文件必须为普通文件且不超过 32 MiB。");
  }
  const fd = openSync(path, "r");
  try {
    const stamp = ({ ino, dev, size, mtimeNs, ctimeNs }: typeof before) => [ino, dev, size, mtimeNs, ctimeNs].join(":");
    if (stamp(before) !== stamp(fstatSync(fd, { bigint: true }))) throw new Error("会话文件正在变化，请稍后重试。");
    const content = readFileSync(fd, "utf8");
    if (!content.endsWith("\n") || stamp(before) !== stamp(fstatSync(fd, { bigint: true })) ||
        stamp(before) !== stamp(statSync(path, { bigint: true }))) {
      throw new Error("会话文件未完整写入或正在变化，请稍后重试。");
    }
    return content;
  } finally {
    closeSync(fd);
  }
}

export function loadSession(path: string) {
  path = realpathSync(path);
  const lines = readStableFile(path).trimEnd().split("\n");
  const parsed = lines.map((line, index): FileEntry => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`会话第 ${index + 1} 行不是有效 JSON。`);
    }
  });
  const header = parseHeader(parsed[0] as SessionHeader);
  const entries = new Map<string, SessionEntry>();
  const parents = new Set<string>();
  for (const entry of parsed.slice(1) as SessionEntry[]) {
    if (!entry || !knownEntries.has(entry.type) || !validId(entry.id) || entries.has(entry.id) ||
        !(entry.parentId === null || entries.has(entry.parentId))) {
      throw new Error("会话包含不支持的条目、重复 ID 或无法定位的父条目。");
    }
    if (entry.type === "message" && typeof entry.message?.role !== "string") {
      throw new Error("会话包含无效消息条目。");
    }
    if (entry.type === "context_edit" && (!entries.has(entry.targetId) ||
        (entry.replacement !== null && typeof entry.replacement?.content !== "string" &&
        !Array.isArray(entry.replacement?.content)))) {
      throw new Error("会话包含无效的 context_edit 条目。");
    }
    entries.set(entry.id, entry);
    if (entry.parentId) parents.add(entry.parentId);
  }
  return { path, header, entries, leaves: [...entries.values()].filter(({ id }) => !parents.has(id)).reverse() };
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(item => item?.type === "text" && typeof item.text === "string" ? [item.text] : []).join("\n");
}

export function collectSession(session: ReturnType<typeof loadSession>, leafId: string, projectId: string, full = false, protectQueued = false) {
  const leaf = session.entries.get(leafId);
  if (!leaf) throw new Error(`找不到叶节点或分支终点 ${leafId}。`);
  const branch: SessionEntry[] = [];
  for (let entry: SessionEntry | undefined = leaf; entry; entry = entry.parentId ? session.entries.get(entry.parentId) : undefined) {
    branch.push(entry);
  }
  branch.reverse();
  const edits = new Map<string, Extract<SessionEntry, { type: "context_edit" }>["replacement"]>();
  const ancestors = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "context_edit") {
      if (!ancestors.has(entry.targetId)) throw new Error("context_edit 目标不在所选分支。");
      edits.set(entry.targetId, entry.replacement);
    }
    ancestors.add(entry.id);
  }

  if (protectQueued) {
    // A user may omit or replace a field after its completed turn was queued.
    // Suppress such older content until a later completed branch can supply the replacement.
    const descendants = new Set([leafId]);
    for (const entry of session.entries.values()) {
      if (entry.parentId && descendants.has(entry.parentId)) {
        descendants.add(entry.id);
        if (entry.type === "context_edit" && ancestors.has(entry.targetId)) edits.set(entry.targetId, null);
      }
    }
  }

  const candidates: (Evidence & { order: number })[] = [];
  let excluded = 0;
  for (const [order, entry] of branch.entries()) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") continue;
    if (message.role === "toolResult" && (/^memory_(?:read|search)$/.test(message.toolName) || (!full && message.toolName === "read"))) continue;
    const replacement = edits.get(entry.id);
    if (replacement === null) {
      excluded++;
      continue;
    }
    const raw = textContent(replacement ? replacement.content : message.content);
    if (!full && message.role === "toolResult" && raw.length > 900) {
      excluded++;
      continue;
    }
    const text = safeText(raw);
    if (!text) continue;
    candidates.push({ id: `pi:${session.header.id}#${entry.id}`, kind: message.role,
      text: !full && text.length > 1200 ? `${text.slice(0, 1200)}\n[excerpt truncated]` : text,
      ...(message.role === "toolResult" && message.isError ? { failedTool: true as const } : {}), order });
  }
  const priority = { user: 3, toolResult: 2, assistant: 1 };
  candidates.sort((a, b) => priority[b.kind] - priority[a.kind] || b.order - a.order);
  let length = 0;
  const selected = full ? candidates : candidates.filter(({ text }) => {
    if (length + text.length > 7_000) return false;
    length += text.length;
    return true;
  });
  selected.sort((a, b) => a.order - b.order);
  const evidence = selected.map(({ order: _order, ...item }) => item);
  const source: Source = { source: "pi", projectId, sessionId: session.header.id, leafId, version: session.header.version!, path: session.path };
  const compactions = branch.filter(entry => entry.type === "compaction").map(entry => `${entry.id} → ${entry.firstKeptEntryId}`);
  return { source, evidence, compactions, excluded: excluded + candidates.length - evidence.length };
}

export function discoverSessions(sessionDir: string, sessionsRoot: string): string[] {
  const paths = new Set<string>();
  function scan(dir: string, nested: boolean) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".jsonl")) paths.add(path);
      if (nested && entry.isDirectory()) scan(path, false);
    }
  }
  scan(sessionsRoot, true);
  scan(sessionDir, false);
  return [...paths].sort().reverse();
}

export function availableEvidence(path: string, sessionId: string, entryIds: string[]): Set<string> {
  try {
    const session = loadSession(path);
    if (session.header.id === sessionId) return new Set(entryIds.filter(id => session.entries.has(id)));
  } catch {
    // The original transcript is unavailable or currently unreadable.
  }
  return new Set();
}
