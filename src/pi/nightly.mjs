// The launch agent starts Pi over RPC so background calls reuse its normal provider registry and auth.
import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const [agentDir, home, piCommand] = process.argv.slice(2);
if (![agentDir, home, piCommand].every(path => path && isAbsolute(path))) {
  process.stderr.write("Pi Memory Wiki nightly requires absolute agent, Wiki and Pi paths.\n");
  process.exit(2);
}
const automatic = join(home, "automatic");
const extension = fileURLToPath(new URL("./index.ts", import.meta.url));

async function run(project, config) {
  const child = spawn(piCommand, [
    "--mode", "rpc", "--offline", "--approve", "--no-session", "--no-extensions", "--no-skills",
    "--no-context-files", "--no-mcp", "--no-tools", "--no-prompt-templates", "--no-themes",
    "--model", `${config.provider}/${config.workflow.model}`, "--extension", extension, "--memory-wiki-nightly",
  ], { cwd: config.workflow.root, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_MEMORY_WIKI_HOME: home },
    stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Nightly Pi timed out.")), 6 * 60 * 60 * 1000);
      const finish = (error, revision) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(revision);
      };
      child.once("error", finish);
      child.once("close", code => finish(new Error(`Pi exited before reporting maintenance (${code}).`)));
      lines.on("line", line => {
        let data;
        try { data = JSON.parse(line); } catch { return; }
        if (data.type === "response" && data.id === "nightly" && !data.success) finish(new Error(data.error));
        if (data.type !== "extension_ui_request" || data.method !== "notify") return;
        if (data.message.startsWith("PI_MEMORY_WIKI_NIGHTLY_OK ")) finish(undefined, data.message.split(" ").at(-1));
        if (data.message.startsWith("PI_MEMORY_WIKI_NIGHTLY_ERROR ")) finish(new Error(data.message.slice(29)));
      });
      child.stdin.on("error", finish);
      child.stdin.write(JSON.stringify({ id: "nightly", type: "prompt", message: `/dream nightly ${project}` }) + "\n");
    });
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

let entries = [];
try {
  entries = readdirSync(automatic, { withFileTypes: true });
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
for (const entry of entries) {
  if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(entry.name)) continue;
  try {
    const config = JSON.parse(readFileSync(join(automatic, entry.name, "settings.json"), "utf8"));
    if (config.mode === "publish" && config.workflow && config.provider) {
      const revision = await run(entry.name, config);
      console.log(`${new Date().toISOString()} ${entry.name} ${revision}`);
    }
  } catch (error) {
    if (error.code === "ENOENT") continue;
    console.error(`${new Date().toISOString()} ${entry.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
