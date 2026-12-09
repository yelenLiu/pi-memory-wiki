import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { storageRoot } from "./project.ts";

export type AutoMode = "off" | "draft" | "publish";
export type AutoSettings = { mode: AutoMode; provider?: string; contributeGlobal?: boolean; workflow?: { root: string; model: string } };

export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function atomicWrite(path: string, value: string, mode = 0o600) {
  const temp = join(dirname(path), `.pi-memory-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, value, { flag: "wx", mode });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function configuredHome(agentDir: string): string {
  if (process.env.PI_MEMORY_WIKI_HOME) return storageRoot();
  const config = readJson<{ home: string }>(join(agentDir, "memory-wiki-location.json"));
  if (!config) return storageRoot();
  if (typeof config.home !== "string" || !isAbsolute(config.home)) throw new Error("Pi 的 Wiki 路径配置无效。");
  return resolve(config.home);
}

export function setupProject(agentDir: string, home: string, root: string, projectId: string, settings: AutoSettings) {
  if (!isAbsolute(home) || /[\u0000-\u001f\x60]/.test(home)) throw new Error("Wiki 路径须为绝对路径，且不能包含控制符或反引号。");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  writeInstructions(join(agentDir, "AGENTS.md"), "pi-memory-wiki-global", [
    "## Global memory", "",
    `Pi Memory Wiki: \`${join(home, "wiki")}\` (Git tree \`global/\`).`, "",
    "Use `memory_search` for reusable technical experience and `memory_read` for the matching claims.",
  ]);
  writeInstructions(join(root, "AGENTS.md"), "pi-memory-wiki", [
    "## Project memory", "",
    `Pi Memory Wiki: \`${join(home, "wiki")}\` (Git tree \`projects/${projectId}/\`).`, "",
    "For troubleshooting, decisions, and limits, call `memory_search` and `memory_read`.",
    "Prefer verified project findings when their conditions match. Use global memory for transferable guidance.",
  ]);
  if (!process.env.PI_MEMORY_WIKI_HOME && configuredHome(agentDir) !== home) {
    atomicWrite(join(agentDir, "memory-wiki-location.json"), JSON.stringify({ home }) + "\n");
  }
  setAutoSettings(home, projectId, settings);
}

function writeInstructions(agents: string, marker: string, lines: string[]) {
  const blockStart = `<!-- ${marker}:start -->`;
  const blockEnd = `<!-- ${marker}:end -->`;
  let original = "";
  let mode = 0o644;
  try {
    const stat = lstatSync(agents);
    if (!stat.isFile()) throw new Error(`AGENTS.md 须为普通文件。 ${agents}`);
    original = readFileSync(agents, "utf8");
    mode = stat.mode;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const block = [blockStart, ...lines, blockEnd].join(eol);
  const start = original.indexOf(blockStart);
  const end = original.indexOf(blockEnd);
  if ((start < 0) !== (end < 0) || (start >= 0 && (end < start || original.indexOf(blockStart, start + 1) >= 0 ||
      original.indexOf(blockEnd, end + 1) >= 0))) {
    throw new Error("AGENTS.md 中的 Wiki 区块不完整或重复。");
  }
  const separator = original ? (original.endsWith(eol) ? eol : eol + eol) : "";
  const content = start < 0 ? original + separator + block + eol
    : original.slice(0, start) + block + original.slice(end + blockEnd.length);
  if (content !== original) atomicWrite(agents, content, mode);
}

export function autoDirectory(home: string, projectId: string): string {
  return join(home, "automatic", projectId);
}

export function autoSettings(home: string, projectId: string): AutoSettings {
  const value = readJson<AutoSettings>(join(autoDirectory(home, projectId), "settings.json")) ?? { mode: "off" };
  if (!["off", "draft", "publish"].includes(value.mode) ||
      (value.contributeGlobal !== undefined && typeof value.contributeGlobal !== "boolean") ||
      (value.workflow !== undefined && (typeof value.workflow.root !== "string" || !isAbsolute(value.workflow.root) ||
        typeof value.workflow.model !== "string" || !value.workflow.model)) ||
      (value.mode !== "off" && (typeof value.provider !== "string" || !value.provider))) {
    throw new Error("自动 Dreaming 配置无效。");
  }
  return value;
}

export function setAutoSettings(home: string, projectId: string, settings: AutoSettings) {
  const dir = autoDirectory(home, projectId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWrite(join(dir, "settings.json"), JSON.stringify(settings) + "\n");
}
