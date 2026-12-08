import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve } from "node:path";

export const projectIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const storageRoot = () => resolve(process.env.PI_MEMORY_WIKI_HOME || resolve(homedir(), ".local/share/pi-memory-wiki"));
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function gitEnvironment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LC_ALL: "C" };
}

type Mapping = { root: string; projectId: string };

export function loadMappings(home: string): Mapping[] {
  let config: { projects: Record<string, string> };
  try {
    config = JSON.parse(readFileSync(resolve(home, "config.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (!config?.projects || typeof config.projects !== "object" || Array.isArray(config.projects)) {
    throw new Error("config.json 必须包含 projects 路径映射。");
  }
  const mappings = new Map<string, string>();
  for (const [path, id] of Object.entries(config.projects)) {
    if (!isAbsolute(path) || typeof id !== "string" || !projectIdPattern.test(id)) {
      throw new Error("projects 的键须为绝对路径，值须为合法项目 ID。");
    }
    let root: string;
    try {
      root = realpathSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (mappings.has(root) && mappings.get(root) !== id) throw new Error("同一个项目根目录有冲突的映射。");
    mappings.set(root, id);
  }
  return [...mappings].map(([root, projectId]) => ({ root, projectId })).sort((a, b) => b.root.length - a.root.length);
}

export function resolveProject(cwd: string, mappings: Mapping[]): Mapping {
  if (!isAbsolute(cwd)) throw new Error("会话工作目录必须是绝对路径。");
  const directory = realpathSync(cwd);
  const mapped = mappings.find(({ root }) => {
    const path = relative(root, directory);
    return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
  });
  if (mapped) return mapped;
  let root = directory;
  try {
    root = realpathSync(execFileSync("git", ["-C", directory, "rev-parse", "--show-toplevel"], {
      encoding: "utf8", env: gitEnvironment(), stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code || (error as { status?: number }).status !== 128) throw error;
  }
  const name = basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "project";
  return { root, projectId: `${name}-${digest(root).slice(0, 24)}` };
}
