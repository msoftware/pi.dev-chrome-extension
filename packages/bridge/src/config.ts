import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_HOST, DEFAULT_PORT, KNOWN_EXTENSION_IDS, normalizeHost, type BridgeFileConfig } from "@pi-browser/shared";

export function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function configPath(): string {
  return path.join(agentDir(), "browser-bridge.json");
}

export function loadFileConfig(): BridgeFileConfig {
  try {
    return JSON.parse(fs.readFileSync(configPath(), "utf8")) as BridgeFileConfig;
  } catch {
    return {};
  }
}

export interface ResolvedConfig {
  port: number;
  /** Normalized bind address (default 127.0.0.1). */
  host: string;
  /** Normalized extra Host header names (API-08). */
  allowedHosts: string[];
  extensionIds: string[];
  helperModel?: string;
  disabledTools: string[];
  uploadRoots: string[];
  debug: boolean;
  /** Ignored invalid values, reported to the operator at start. */
  warnings: string[];
}

/** Flag wins over file (API-04); the same order applies to the host. Invalid values fall through to the next level. */
export function resolveConfig(flagPort: string | boolean | undefined, flagHost?: string | boolean | undefined, file: BridgeFileConfig = loadFileConfig()): ResolvedConfig {
  const f = file;
  const warnings: string[] = [];
  const flag = typeof flagPort === "string" && flagPort ? Number.parseInt(flagPort, 10) : NaN;
  const port = Number.isInteger(flag) && flag > 0 && flag < 65536 ? flag : f.port && f.port > 0 ? f.port : DEFAULT_PORT;

  const flagHostText = typeof flagHost === "string" && flagHost.trim() ? flagHost : undefined;
  const flagHostOk = flagHostText !== undefined ? normalizeHost(flagHostText) : null;
  if (flagHostText !== undefined && flagHostOk === null) warnings.push(`Ignoring invalid --browser-host "${flagHostText}" (expected a bare hostname, IPv4 or IPv6 address).`);
  const fileHostOk = f.host !== undefined ? normalizeHost(f.host) : null;
  if (f.host !== undefined && fileHostOk === null) warnings.push(`Ignoring invalid "host" in ${configPath()}: ${JSON.stringify(f.host)}.`);
  const host = flagHostOk ?? fileHostOk ?? DEFAULT_HOST;

  const allowedHosts: string[] = [];
  for (const h of Array.isArray(f.allowedHosts) ? f.allowedHosts : []) {
    const n = normalizeHost(h);
    if (n === null) warnings.push(`Ignoring invalid "allowedHosts" entry in ${configPath()}: ${JSON.stringify(h)}.`);
    else if (!allowedHosts.includes(n)) allowedHosts.push(n);
  }

  return {
    port,
    host,
    allowedHosts,
    extensionIds: [...new Set([...KNOWN_EXTENSION_IDS, ...(f.extensionId ? [f.extensionId] : []), ...(f.extensionIds ?? [])])],
    helperModel: f.helperModel,
    disabledTools: f.disabledTools ?? [],
    uploadRoots: f.uploadRoots ?? [],
    debug: !!f.debug || process.env.PI_BROWSER_DEBUG === "1",
    warnings,
  };
}
