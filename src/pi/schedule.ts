import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, openSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digest } from "../project.ts";
import { atomicWrite } from "../settings.ts";

const nightly = fileURLToPath(new URL("./nightly.mjs", import.meta.url));

function xml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);
}

export function nightlyDefinition(config: { agentDir: string; home: string; piCommand: string; nodeCommand: string; hour?: number }) {
  const { agentDir, home, piCommand, nodeCommand, hour = 1 } = config;
  if (![agentDir, home, piCommand, nodeCommand].every(isAbsolute) || !Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error("夜间维护需要绝对路径和有效的小时。");
  }
  const label = `org.pi-memory-wiki.${digest(agentDir + "\n" + home).slice(0, 16)}`;
  const logDir = join(home, "nightly");
  const log = join(logDir, "run.log");
  const path = [...new Set([
    nodeCommand.slice(0, nodeCommand.lastIndexOf("/")), piCommand.slice(0, piCommand.lastIndexOf("/")),
    "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin",
  ])].join(":");
  const args = [nodeCommand, nightly, agentDir, home, piCommand].map(value => `<string>${xml(value)}</string>`).join("");
  return { label, log, logDir, plist: [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `<key>Label</key><string>${label}</string>`,
    `<key>ProgramArguments</key><array>${args}</array>`,
    `<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string></dict>`,
    `<key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>0</integer></dict>`,
    "<key>RunAtLoad</key><true/>",
    `<key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>`,
    "</dict></plist>", "",
  ].join("\n") };
}

export function installNightly(agentDir: string, home: string, hour = 1): string {
  if (process.platform !== "darwin" || typeof process.getuid !== "function") throw new Error("定时安装需要 macOS 用户会话。");
  const piCommand = resolve(execFileSync("/usr/bin/which", ["pi"], { encoding: "utf8" }).trim());
  const { label, log, logDir, plist } = nightlyDefinition({ agentDir, home, piCommand, nodeCommand: process.execPath, hour });
  const dir = join(homedir(), "Library", "LaunchAgents");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${label}.plist`);
  if (!existsSync(log)) closeSync(openSync(log, "a", 0o600));
  chmodSync(log, 0o600);
  atomicWrite(file, plist);
  execFileSync("/usr/bin/plutil", ["-lint", file], { stdio: "pipe" });
  const domain = `gui/${process.getuid()}`;
  try {
    execFileSync("/bin/launchctl", ["bootout", `${domain}/${label}`], { stdio: "pipe" });
  } catch {
    // The first install has no job to stop.
  }
  execFileSync("/bin/launchctl", ["bootstrap", domain, file], { stdio: "pipe" });
  execFileSync("/bin/launchctl", ["print", `${domain}/${label}`], { stdio: "pipe" });
  return label;
}
