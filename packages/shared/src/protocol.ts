/** Wire protocol between the Chrome extension and pi-browser-bridge (HTTP + SSE). */

export const BRIDGE_VERSION = "0.1.0";
export const DEFAULT_PORT = 47823;
/** Default bridge address: loopback only. Other hosts are opt-in (see host.ts). */
export const DEFAULT_HOST = "127.0.0.1";
export const HEARTBEAT_MS = 15_000;
export const EVENT_BACKLOG_COUNT = 500;
export const EVENT_BACKLOG_MS = 5 * 60_000;
export const DEFAULT_TOOL_DEADLINE_MS = 120_000;
export const PAIRING_CODE_TTL_MS = 5 * 60_000;

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string };

export interface ToolRequest {
  requestId: string;
  toolCallId: string;
  tool: string;
  args: Record<string, unknown>;
  sessionId: string;
  deadlineMs: number;
}

export interface ToolResult {
  requestId: string;
  ok: boolean;
  content: ContentBlock[];
  details?: Record<string, unknown>;
  /** Usage reported by helper model calls (find). */
  usage?: unknown;
}

export interface ToolProgress {
  requestId: string;
  message: string;
  index?: number;
  total?: number;
}

export type RunState = "started" | "ended" | "settled";

export type BridgeEvent =
  | { type: "hello"; sessionId: string; model: string | null; bridgeVersion: string; /** the agent is working right now (lets a restarted extension restore its indicators) */ running?: boolean }
  | { type: "run_state"; state: RunState; aborted?: boolean; sessionId?: string }
  | { type: "assistant_delta"; text: string; sessionId?: string }
  | { type: "assistant_message"; text: string; thinking?: string; sessionId?: string }
  | { type: "user_message"; text: string; source: "terminal" | "panel"; sessionId?: string }
  | { type: "tool_request"; request: ToolRequest }
  | { type: "tool_cancel"; requestId: string }
  | { type: "tool_activity"; phase: "start" | "end"; toolCallId: string; toolName: string; summary: string; isError?: boolean; sessionId?: string }
  | { type: "error"; message: string; sessionId?: string }
  | { type: "heartbeat" };

export interface SequencedEvent {
  id: number;
  event: BridgeEvent;
}

export interface TabContextEntry {
  id: number;
  title: string;
  url: string;
}

export interface PromptBody {
  text: string;
  attachments?: { mimeType: string; data: string; name?: string }[];
  tabContext?: TabContextEntry[];
  sessionId?: string;
}

export interface HealthResponse {
  running?: boolean;
  bridgeVersion: string;
  piVersion: string;
  paired: boolean;
  model: string | null;
  sessionId: string;
}

export interface ModelInfo {
  id: string;
  provider: string;
  name: string;
  reasoning: boolean;
}

export interface ModelsResponse {
  models: ModelInfo[];
  thinkingLevels: string[];
  current: { model: string | null; thinkingLevel: string };
}

export interface ConfigBody {
  /** The extension's enterprise policy or settings forbid the javascript_tool: stop offering it to the model (JS-05). */
  javascriptTool?: boolean;
  model?: string;
  thinkingLevel?: string;
  permissionMode?: PermissionMode;
}

export type PermissionMode = "ask" | "plan" | "auto" | "allow";

export interface SessionSummary {
  id: string;
  name: string;
  updatedAt: number;
  live?: boolean;
  running?: boolean;
  cwd?: string;
}

export interface BridgeFileConfig {
  port?: number;
  /** Address the bridge binds to (default 127.0.0.1). Anything but loopback sends traffic in clear text. */
  host?: string;
  /** Extra Host header names the bridge accepts besides 127.0.0.1/localhost (API-08); needed for a wildcard bind. */
  allowedHosts?: string[];
  /** Provider/model id used for `find` and the auto-mode check; defaults to the cheapest available. */
  helperModel?: string;
  /** Tool names disabled by configuration. */
  disabledTools?: string[];
  /** Extra directories file_upload may read from. */
  uploadRoots?: string[];
  /** Extra extension IDs the bridge accepts (e.g. a Chrome Web Store build). */
  extensionIds?: string[];
  extensionId?: string;
  debug?: boolean;
}
