import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export interface QuotaMeterQuery {
  providerIds: string[];
  modelIds?: string[];
  sinceMs: number;
  untilMs: number;
  clock: "created" | "completed";
}

export interface QuotaMeterMessage {
  id: string;
  role: "assistant";
  providerID: string;
  modelID: string;
  time: { created: number; completed?: number };
  tokens?: { input: number; output: number; reasoning?: number; cache: { read: number; write: number } };
}

/** Only invoked by explicitly enabled local estimates. A bounded child keeps SQLite off the host event loop. */
export async function readQuotaMetering(query: QuotaMeterQuery, signal: AbortSignal): Promise<QuotaMeterMessage[]> {
  signal.throwIfAborted();
  if (!query.providerIds.length || query.providerIds.length > 128 || (query.modelIds?.length ?? 0) > 128 ||
      !Number.isSafeInteger(query.sinceMs) || !Number.isSafeInteger(query.untilMs) || query.untilMs < query.sinceMs) {
    throw new Error("Invalid local quota estimate window");
  }
  const override = process.env.OPENCODE_DB?.trim();
  if (override === ":memory:") throw new Error("Local quota estimates require a file-backed OpenCode database");
  const database = resolve(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", override || "opencode.db");
  const worker = fileURLToPath(new URL(`./quota-metering-worker.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url));
  const runtime = /^(?:bun|node)(?:\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : process.versions.bun ? "bun" : "node";
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const run = await promisify(execFile)(runtime, [worker, database, JSON.stringify(query)], {
    cwd: fileURLToPath(new URL(".", import.meta.url)), env, signal, timeout: 5000,
    killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, encoding: "utf8", windowsHide: true,
  }).catch(() => {
    signal.throwIfAborted();
    throw new Error("Local quota estimate unavailable: the OpenCode usage database could not be read within the scan limit");
  });
  return JSON.parse(run.stdout) as QuotaMeterMessage[];
}
