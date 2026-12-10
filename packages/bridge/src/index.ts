import crypto from "node:crypto";
import {
  SessionManager,
  VERSION as PI_VERSION,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  BRIDGE_VERSION,
  SYSTEM_PROMPT_SECTION,
  TOOL_DEFS,
  TOOL_NAMES,
  bridgeBaseUrl,
  deadlineFor,
  isLoopbackHost,
  formatTabContext,
  type ContentBlock,
  type ConfigBody,
  type ModelsResponse,
  type PermissionMode,
  type PromptBody,
  type SessionSummary,
  type ToolProgress,
  type ToolRequest,
  type ToolResult,
} from "@pi-browser/shared";
import { resolveConfig, type ResolvedConfig } from "./config";
import { BridgeCluster, type ClusterStatus } from "./cluster";
import { formatMatches, pickHelperModel, runFind, runReview } from "./find";
import { Logger } from "./logger";
import { HttpError } from "./server";
import { TokenStore } from "./token-store";
import { checkUploadPaths } from "./upload-paths";

export interface SessionController {
  newSession?(): Promise<{ id: string }>;
}

export interface BridgeOptions {
  /** Provided by the headless host (API-02), which can replace sessions. */
  controller?: SessionController;
  tokenFile?: string;
  /** Override IPC socket path for multi-process clustering; pass null to disable. */
  ipcPath?: string | null;
  /** Where messages for the operator go when there is no terminal UI (the headless host prints them). */
  onNotify?: (message: string, level: "info" | "warning" | "error") => void;
  /** Create a pairing code when the bridge starts (host mode has no /browser command to type). */
  pairOnStart?: "if-unpaired" | "always";
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function createBridgeExtension(options: BridgeOptions = {}): ExtensionFactory {
  return function piBrowserBridge(pi: ExtensionAPI) {
    pi.registerFlag("browser-port", { description: "Port of the pi-browser-bridge HTTP server (default 47823)", type: "string" });
    pi.registerFlag("browser-host", { description: "Address the pi-browser-bridge HTTP server binds to (default 127.0.0.1; anything else is clear-text HTTP)", type: "string" });

    const tokens = new TokenStore(options.tokenFile);
    const log = new Logger(false);
    let cfg: ResolvedConfig = resolveConfig(undefined);
    let cluster: BridgeCluster | null = null;
    let ctxRef: ExtensionContext | null = null;
    let toolsOff = false;
    let jsOff = false; // the extension reports the JavaScript tool as disabled (policy or setting)
    let permissionMode: PermissionMode = "ask";

    const notify = (c: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") => {
      if (options.onNotify) options.onNotify(message, level);
      else c.ui.notify(message, level);
    };

    const updateFooter = (st: ClusterStatus) => {
      const c = ctxRef;
      if (!c || !c.hasUI || options.onNotify) return;
      if (st.role === "offline") {
        c.ui.setStatus?.("browser", "browser off");
        return;
      }
      const roleTag = st.role === "follower" ? " (shared)" : st.peerCount > 1 ? ` (${st.peerCount} sessions)` : "";
      const pairTag = st.paired ? "" : " (not paired)";
      c.ui.setStatus?.("browser", `browser :${st.actualPort}${roleTag}${pairTag}`);
    };

    const ctx = (): ExtensionContext => {
      if (!ctxRef) throw new HttpError(503, "pi session not ready");
      return ctxRef;
    };

    const currentModelId = () => (ctxRef?.model ? `${ctxRef.model.provider}/${ctxRef.model.id}` : null);

    // ---- tools -----------------------------------------------------------------------------------------------------
    for (const def of TOOL_DEFS) {
      pi.registerTool({
        name: def.name,
        label: def.label,
        description: def.description,
        parameters: def.parameters,
        annotations: def.annotations,
        promptSnippet: `${def.name}: ${def.description.split(". ")[0]}`,
        executionMode: "sequential",
        async execute(toolCallId, params: any, signal, onUpdate, c) {
          if (!cluster?.isReady) throw new Error("Browser bridge is not running. Use /browser to check its status.");
          if (cfg.disabledTools.includes(def.name)) throw new Error(`The ${def.name} tool is disabled in the bridge configuration.`);
          const args = (params ?? {}) as Record<string, unknown>;
          const emitProgress = (message: string) => onUpdate?.({ content: [{ type: "text", text: message }], details: undefined });
          if (def.name === "find") return execFind(c, toolCallId, args, signal, emitProgress);
          if (def.name === "file_upload") {
            const chk = checkUploadPaths(((args.paths as string[]) ?? []).map(String), c.cwd, cfg.uploadRoots);
            if (!chk.ok) throw new Error(chk.error);
            args.paths = chk.paths;
          }
          const res = await callBrowser(def.name, toolCallId, args, signal, emitProgress);
          return toAgentResult(def.name, res);
        },
      });
    }

    // Recent user inputs of this session, from any source (terminal, RPC, panel). The extension only knows
    // prompts typed into its own panel, so reviews of agents driven from elsewhere arrived with an empty task.
    const recentInputs: string[] = [];
    function rememberInput(text: string | undefined) {
      const t = (text ?? "").trim();
      if (!t) return;
      if (recentInputs[recentInputs.length - 1] === t) return;
      recentInputs.push(t);
      if (recentInputs.length > 3) recentInputs.shift();
    }
    function sessionTask(): string {
      return recentInputs.join("\n\n---\n\n").slice(-6000);
    }

    function sessionId(): string {
      try {
        return ctxRef?.sessionManager.getSessionId() ?? "none";
      } catch {
        return "none";
      }
    }

    async function callBrowser(
      tool: string,
      toolCallId: string,
      args: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onProgress?: (m: string) => void,
    ): Promise<ToolResult> {
      if (!cluster) throw new Error("Browser bridge is not running");
      const req: ToolRequest = {
        requestId: `req_${crypto.randomBytes(8).toString("hex")}`,
        toolCallId,
        tool,
        args,
        sessionId: sessionId(),
        deadlineMs: deadlineFor(tool, args),
      };
      log.debug("tool_request", { tool, args, sessionId: req.sessionId });
      const r = await cluster.callTool(req, signal, onProgress);
      log.debug("tool_result", { tool, ok: r.ok });
      return r;
    }

    /** API-12: 1:1 content mapping; ok:false -> thrown error so pi marks the result failed. */
    function toAgentResult(tool: string, r: ToolResult) {
      if (!r.ok) {
        const text = r.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
        throw new Error(text || `${tool} failed`);
      }
      const content = r.content.map((c: ContentBlock) =>
        c.type === "text" ? { type: "text" as const, text: c.text } : { type: "image" as const, mimeType: c.mimeType, data: c.data },
      );
      if (!content.length) content.push({ type: "text" as const, text: "Done." });
      return { content, details: (r.details ?? undefined) as any, usage: r.usage as any };
    }

    async function execFind(
      c: ExtensionContext,
      toolCallId: string,
      args: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onProgress: (m: string) => void,
    ) {
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("query is required");
      onProgress("Reading page outline…");
      const treeRes = await callBrowser("__get_tree", toolCallId, { tabId: args.tabId, filter: "all", depth: 30, max_chars: 120_000 }, signal);
      if (!treeRes.ok) throw new Error(treeRes.content.map((x) => (x.type === "text" ? x.text : "")).join("\n") || "Could not read the page");
      const tree = treeRes.content.map((x) => (x.type === "text" ? x.text : "")).join("\n");
      const url = String((treeRes.details as any)?.tabUrl ?? "");
      onProgress("Asking helper model…");
      const helper = pickHelperModel(c, cfg.helperModel);
      const { matches, usage } = await runFind(c, helper, query, tree, url, signal);
      let rects: Record<string, { x: number; y: number; w: number; h: number } | null> = {};
      if (matches.length) {
        const rr = await callBrowser("__get_rects", toolCallId, { tabId: args.tabId, refs: matches.map((m) => m.ref) }, signal);
        if (rr.ok) rects = ((rr.details as any)?.rects ?? {}) as typeof rects;
      }
      return { content: formatMatches(matches, rects), details: { matches, helper: helper ? `${helper.provider}/${helper.id}` : null } as any, usage: usage as any };
    }

    // ---- prompt composition ------------------------------------------------------------------------------------------
    function toContent(body: PromptBody) {
      const parts: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [];
      let text = body.text ?? "";
      const tc = formatTabContext(body.tabContext ?? []);
      if (tc) text += `\n\n${tc}`;
      parts.push({ type: "text", text });
      for (const a of body.attachments ?? []) parts.push({ type: "image", data: a.data, mimeType: a.mimeType });
      return parts;
    }

    // ---- sessions --------------------------------------------------------------------------------------------------------
    async function listSessions(): Promise<SessionSummary[]> {
      const c = ctx();
      const infos = await SessionManager.list(c.cwd);
      return infos
        .map((i) => ({ id: i.id, name: i.name || i.firstMessage?.slice(0, 80) || i.id, updatedAt: i.modified.getTime() }))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    async function sessionMessages(id: string): Promise<unknown[]> {
      const c = ctx();
      const file = SessionManager.findById(c.cwd, id);
      if (!file) throw new HttpError(404, "Unknown session");
      const sm = SessionManager.open(file);
      const out: unknown[] = [];
      for (const e of sm.getBranch()) {
        if (e.type !== "message") continue;
        const m: any = e.message;
        if (m.role === "user") out.push({ role: "user", text: contentText(m.content) });
        else if (m.role === "assistant") out.push({ role: "assistant", text: contentText(m.content), tools: (m.content ?? []).filter((x: any) => x.type === "toolCall").map((x: any) => ({ id: x.id, name: x.name, args: x.arguments })) });
        else if (m.role === "toolResult") out.push({ role: "tool", toolCallId: m.toolCallId, toolName: m.toolName, text: contentText(m.content), isError: !!m.isError });
      }
      return out;
    }

    function contentText(content: unknown): string {
      if (typeof content === "string") return content;
      if (!Array.isArray(content)) return "";
      return content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("");
    }

    async function models(): Promise<ModelsResponse> {
      const c = ctx();
      const list = c.modelRegistry.getAvailable().map((m) => ({
        id: `${m.provider}/${m.id}`,
        provider: String(m.provider),
        name: (m as any).name ?? m.id,
        reasoning: !!m.reasoning,
      }));
      return { models: list, thinkingLevels: THINKING_LEVELS, current: { model: currentModelId(), thinkingLevel: pi.getThinkingLevel() } };
    }

    async function setConfig(body: ConfigBody) {
      const c = ctx();
      if (body.model) {
        const [prov, ...rest] = body.model.split("/");
        const m = c.modelRegistry.find(prov, rest.join("/"));
        if (!m) throw new HttpError(400, `Unknown model ${body.model}`);
        const ok = await pi.setModel(m);
        if (!ok) throw new HttpError(400, `No credentials configured for ${prov}`);
      }
      if (body.thinkingLevel) {
        if (!THINKING_LEVELS.includes(body.thinkingLevel)) throw new HttpError(400, "Unknown thinking level");
        pi.setThinkingLevel(body.thinkingLevel as any);
      }
      if (body.permissionMode) permissionMode = body.permissionMode;
      if (body.javascriptTool !== undefined && (body.javascriptTool === false) !== jsOff) {
        jsOff = body.javascriptTool === false;
        applyToolState();
      }
    }

    // ---- lifecycle ---------------------------------------------------------------------------------------------------------
    async function startServer(c: ExtensionContext) {
      if (cluster) return;
      cfg = resolveConfig(pi.getFlag("browser-port"), pi.getFlag("browser-host"));
      log.setEnabled(cfg.debug);
      for (const w of cfg.warnings) notify(c, `pi-browser-bridge: ${w}`, "warning");
      const cl = new BridgeCluster({
        port: cfg.port,
        host: cfg.host,
        allowedHosts: cfg.allowedHosts,
        extensionIds: cfg.extensionIds,
        piVersion: PI_VERSION,
        tokens,
        log,
        ipcPath: options.ipcPath,
        local: {
          getSession: () => ({
            sessionId: sessionId(),
            model: currentModelId(),
            running: ctxRef ? !ctxRef.isIdle() : false,
            cwd: ctxRef?.cwd ?? process.cwd(),
          }),
          async prompt(body) {
            if (!body?.text && !body?.attachments?.length) throw new HttpError(400, "text required");
            rememberInput(body.text);
            cluster?.emitEvent({ type: "user_message", text: body.text ?? "", source: "panel", sessionId: sessionId() });
            const idle = ctx().isIdle();
            pi.sendUserMessage(toContent(body), idle ? undefined : { deliverAs: "followUp" });
          },
          async steer(body) {
            rememberInput(body.text);
            cluster?.emitEvent({ type: "user_message", text: body.text ?? "", source: "panel", sessionId: sessionId() });
            pi.sendUserMessage(toContent(body), { deliverAs: "steer" });
          },
          async abort() {
            ctx().abort();
          },
          listSessions,
          async newSession() {
            if (!options.controller?.newSession) {
              throw new HttpError(409, "In terminal mode, start a new session in pi with /new (or run /browser new). The panel follows automatically.");
            }
            return options.controller.newSession();
          },
          sessionMessages,
          models,
          setConfig,
          async find(body) {
            const c2 = ctx();
            const helper = pickHelperModel(c2, cfg.helperModel);
            const { matches, usage } = await runFind(c2, helper, String(body.query ?? ""), String(body.tree ?? ""), String(body.url ?? ""), c2.signal);
            return { matches, usage };
          },
          async review(body) {
            const c2 = ctx();
            // This process owns the session, so its own inputs are the task; the extension's value is a fallback.
            return runReview(c2, pickHelperModel(c2, cfg.helperModel), { ...body, task: sessionTask() || body.task }, c2.signal);
          },
          onConfigSync(sync) {
            if (sync.permissionMode) permissionMode = sync.permissionMode;
            if (sync.javascriptTool !== undefined && (sync.javascriptTool === false) !== jsOff) {
              jsOff = sync.javascriptTool === false;
              applyToolState();
            }
          },
          onStatusChange(st) {
            updateFooter(st);
            if (st.role === "offline" && st.error) notify(c, `pi-browser-bridge: ${st.error}`, "error");
          },
        },
      });
      cluster = cl;
      await cl.start();
    }

    pi.on("session_start", async (_e, c) => {
      ctxRef = c;
      await startServer(c);
      applyToolState();
      cluster?.updateSession();
      const st = cluster ? await cluster.getStatus() : null;
      if (cluster?.isReady && options.pairOnStart && (options.pairOnStart === "always" || !st?.paired)) {
        const { code } = await cluster.createPairingCode();
        notify(c, `Pairing code: ${code}  (valid 5 minutes). Enter it in the extension's side panel.`);
      }
      cluster?.emitEvent({ type: "hello", sessionId: sessionId(), model: currentModelId(), bridgeVersion: BRIDGE_VERSION, running: !c.isIdle() });
      if (st) updateFooter(st);
    });

    pi.on("session_shutdown", async () => {
      const cl = cluster;
      cluster = null;
      ctxRef = null;
      log.close();
      if (cl) await cl.stop();
    });

    function applyToolState() {
      const active = new Set(pi.getActiveTools());
      for (const n of TOOL_NAMES) {
        if (toolsOff || cfg.disabledTools.includes(n) || (jsOff && n === "javascript_tool")) active.delete(n);
        else active.add(n);
      }
      pi.setActiveTools([...active]);
    }

    // ---- events -> SSE ----------------------------------------------------------------------------------------------------------
    pi.on("before_agent_start", async (e) => {
      if (toolsOff) return;
      e.systemPromptOptions.sections = { ...e.systemPromptOptions.sections, browser_work: SYSTEM_PROMPT_SECTION };
    });
    pi.on("input", async (e, c) => {
      ctxRef = c;
      rememberInput(e.text);
      if (e.source === "interactive") cluster?.emitEvent({ type: "user_message", text: e.text, source: "terminal", sessionId: sessionId() });
      return { action: "continue" };
    });
    pi.on("agent_start", async (_e, c) => {
      ctxRef = c;
      cluster?.updateSession();
      cluster?.emitEvent({ type: "run_state", state: "started", sessionId: sessionId() });
    });
    pi.on("agent_end", async () => void cluster?.emitEvent({ type: "run_state", state: "ended", sessionId: sessionId() }));
    pi.on("agent_settled", async (e) => {
      cluster?.updateSession();
      cluster?.emitEvent({ type: "run_state", state: "settled", aborted: e.aborted, sessionId: sessionId() });
    });
    pi.on("message_update", async (e) => {
      const ev = e.assistantMessageEvent;
      if (ev.type === "text_delta") cluster?.emitEvent({ type: "assistant_delta", text: ev.delta, sessionId: sessionId() });
    });
    pi.on("message_end", async (e) => {
      const m: any = e.message;
      if (m?.role !== "assistant") return;
      const text = (m.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
      const thinking = (m.content ?? []).filter((c: any) => c.type === "thinking").map((c: any) => c.thinking ?? c.text ?? "").join("");
      cluster?.emitEvent({ type: "assistant_message", text, thinking: thinking || undefined, sessionId: sessionId() });
      if (m.stopReason === "error" && m.errorMessage) cluster?.emitEvent({ type: "error", message: String(m.errorMessage), sessionId: sessionId() });
    });
    pi.on("tool_execution_start", async (e) => {
      cluster?.emitEvent({ type: "tool_activity", phase: "start", toolCallId: e.toolCallId, toolName: e.toolName, summary: summarize(e.toolName, e.args), sessionId: sessionId() });
    });
    pi.on("tool_execution_end", async (e) => {
      cluster?.emitEvent({ type: "tool_activity", phase: "end", toolCallId: e.toolCallId, toolName: e.toolName, summary: "", isError: e.isError, sessionId: sessionId() });
    });

    // ---- /browser command ---------------------------------------------------------------------------------------------------------
    pi.registerCommand("browser", {
      description: "Browser bridge: status | pair | revoke [id] | tools on|off | new",
      async handler(args, c) {
        const [sub, arg] = args.trim().split(/\s+/);
        switch (sub || "status") {
          case "pair": {
            if (!cluster?.isReady) return void notify(c, "Browser bridge is not running.", "error");
            const { code, expiresAt } = await cluster.createPairingCode();
            notify(c, `Pairing code: ${code}  (valid until ${new Date(expiresAt).toLocaleTimeString()}). Enter it in the extension's side panel.`);
            return;
          }
          case "revoke": {
            if (!cluster?.isReady) return void notify(c, "Browser bridge is not running.", "error");
            const n = await cluster.revoke(arg);
            notify(c, n ? `Revoked ${n} paired browser(s).` : "No matching paired browser.");
            return;
          }
          case "tools": {
            if (arg !== "on" && arg !== "off") return void notify(c, "Usage: /browser tools on|off", "warning");
            toolsOff = arg === "off";
            applyToolState();
            notify(c, `Browser tools ${toolsOff ? "disabled" : "enabled"}.`);
            return;
          }
          case "new": {
            await c.newSession();
            return;
          }
          default: {
            const st = cluster ? await cluster.getStatus() : null;
            const lines = [
              st && st.role !== "offline"
                ? `Bridge (${st.role}, ${st.peerCount} pi session(s)) on ${bridgeBaseUrl(st.host, st.actualPort)}`
                : `Bridge not running${st?.error ? `: ${st.error}` : ""}`,
              ...(st && st.role === "leader" && !isLoopbackHost(st.host)
                ? [`Accepted Host names: ${cfg.allowedHosts.concat(["127.0.0.1", "localhost", st.host]).filter((v, i, a) => a.indexOf(v) === i).join(", ")}  (clear-text HTTP, use only over VPN/Tailscale/SSH tunnel)`]
                : []),
              `Browser stream: ${st?.browserConnected ? "connected" : "not connected"}`,
              `Paired browsers: ${st?.devices.length ? st.devices.map((d) => `${d.label} (${d.id})`).join(", ") : "none"}`,
              `Tools: ${toolsOff ? "off" : "on"}  Mode: ${permissionMode}`,
              st?.activeCode ? `Pairing code: ${st.activeCode.code}` : "No pairing code active. Run /browser pair.",
            ];
            notify(c, lines.join("\n"));
          }
        }
      },
    });

  };
}

function summarize(tool: string, args: any): string {
  try {
    if (tool === "bash") return String(args?.command ?? "").slice(0, 200);
    if (tool === "read" || tool === "write" || tool === "edit") return String(args?.path ?? args?.file_path ?? "");
    if (tool === "computer") return `${args?.action ?? ""}${args?.ref ? ` ${args.ref}` : args?.coordinate ? ` (${args.coordinate.join(", ")})` : ""}${args?.text ? ` "${String(args.text).slice(0, 60)}"` : ""}`;
    if (tool === "navigate") return String(args?.url ?? "");
    const s = JSON.stringify(args ?? {});
    return s.length > 160 ? `${s.slice(0, 160)}…` : s;
  } catch {
    return "";
  }
}

export default createBridgeExtension();
