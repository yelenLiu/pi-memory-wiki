import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { digest } from "../project.ts";
import { safeText } from "../text.ts";
import type { Import } from "../wiki.ts";
import type { Evidence, SessionEvidence } from "../dreaming.ts";

export type SourceLine = { id: string; text: string; kind: Evidence["kind"] | "document"; failedTool?: true };
export type Input = { id: string; label: string; date?: string; import: Import; pages: SourceLine[][] };

const pageSize = 3800;
function pages(lines: SourceLine[]): SourceLine[][] {
  const output: SourceLine[][] = [];
  let page: SourceLine[] = [];
  let length = 0;
  for (const line of lines) {
    const chars = [...line.text];
    for (let offset = 0; offset < chars.length; offset += pageSize - 300) {
      const text = chars.slice(offset, offset + pageSize - 300).join("");
      const size = text.length + line.id.length + 70;
      if (page.length && length + size > pageSize) {
        output.push(page);
        page = [];
        length = 0;
      }
      page.push({ ...line, text });
      length += size;
    }
  }
  if (page.length) output.push(page);
  return output;
}

export function sessionInput(session: SessionEvidence, timestamp?: string): Input {
  const { source, evidence } = session;
  const inputDigest = digest(JSON.stringify(evidence));
  const fingerprint = digest(JSON.stringify(["workflow-1", source.projectId, source.sessionId, source.leafId, inputDigest]));
  return { id: fingerprint, label: `Pi ${source.sessionId}#${source.leafId}`, date: isoDay(timestamp),
    pages: pages(evidence), import: { ...source, inputDigest, fingerprint } };
}

function isoDay(value?: string): string | undefined {
  return value && /^\d{4}-\d\d-\d\d/.test(value) ? value.slice(0, 10) : undefined;
}

const textExt = new Set([".txt", ".md", ".csv", ".tsv", ".log", ".json", ".jsonl"]);
const officeExt = new Set([".docx", ".xlsx", ".pptx", ".eml"]);
const normalizer = fileURLToPath(new URL("./normalize.py", import.meta.url));
const pdf = fileURLToPath(new URL("./normalize-pdf.swift", import.meta.url));
const options = { encoding: "utf8" as const, maxBuffer: 32 * 1024 * 1024, timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] as const };

function normalize(path: string): string {
  const ext = extname(path).toLowerCase();
  if (textExt.has(ext)) return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  if (officeExt.has(ext)) return execFileSync("python3", [normalizer, path], { ...options, stdio: [...options.stdio] });
  if (ext === ".doc" || ext === ".rtf") return execFileSync("textutil", ["-convert", "txt", "-stdout", path], { ...options, stdio: [...options.stdio] });
  if (ext === ".pdf") {
    try {
      const text = execFileSync("pdftotext", ["-layout", path, "-"], { ...options, stdio: [...options.stdio] });
      const pageText = text.replace(/\f\s*$/, "").split("\f");
      if (pageText.every(page => page.trim())) return text;
      if (process.platform !== "darwin") throw new Error("PDF 存在未提取到文本的页，需要先做 OCR。");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (process.platform !== "darwin") throw new Error("PDF 导入需要 pdftotext。");
    }
    return execFileSync("swift", [pdf, path], { ...options, stdio: [...options.stdio] });
  }
  throw new Error(`不支持的文档格式 ${ext || "(无扩展名)"}。`);
}

export function documentPaths(path: string): string[] {
  const files: string[] = [];
  function visit(candidate: string) {
    const entry = lstatSync(candidate);
    if (entry.isFile()) files.push(realpathSync(candidate));
    else if (entry.isDirectory()) {
      for (const name of readdirSync(candidate).sort()) {
        if (!name.startsWith(".")) visit(join(candidate, name));
      }
    } else throw new Error(`文档输入须为普通文件或目录：${candidate}`);
  }
  visit(path);
  if (!files.length) throw new Error("目录没有可导入的文档。");
  return files;
}

export function documentInput(path: string, projectId: string): Input {
  const stat = statSync(path, { bigint: true });
  if (!stat.isFile() || stat.size > 32n * 1024n * 1024n) throw new Error(`文档须为不超过 32 MiB 的普通文件：${path}`);
  const text = safeText(normalize(path).replace(/\r\n?/g, "\n"));
  const originalDigest = createHash("sha256").update(readFileSync(path)).digest("hex");
  const after = statSync(path, { bigint: true });
  if (stat.ino !== after.ino || stat.size !== after.size || stat.mtimeNs !== after.mtimeNs || stat.ctimeNs !== after.ctimeNs) {
    throw new Error(`导入时文件发生变化：${path}`);
  }
  if (!text) throw new Error(`文档未提取到文本：${path}`);
  const inputDigest = digest(text);
  const fingerprint = digest(JSON.stringify(["document", projectId, path, inputDigest]));
  const sessionId = fingerprint.slice(0, 32);
  const lines: SourceLine[] = text.split("\n").flatMap((line, i) => line.trim()
    ? [{ id: `doc:${sessionId}#L${i + 1}`, kind: "document", text: line }] : []);
  return { id: fingerprint, label: safeText(basename(path)), pages: pages(lines),
    import: { fingerprint, source: "document", projectId, sessionId, leafId: "", version: 1, inputDigest, originalDigest, path } };
}


export function availableDocument(source: Import): boolean {
  try {
    const stat = statSync(source.path);
    return stat.isFile() && stat.size <= 32 * 1024 * 1024 &&
      (!source.originalDigest || createHash("sha256").update(readFileSync(source.path)).digest("hex") === source.originalDigest);
  } catch {
    return false;
  }
}
