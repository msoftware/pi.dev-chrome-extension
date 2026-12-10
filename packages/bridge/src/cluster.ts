import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  BRIDGE_VERSION,
  bridgeBaseUrl,
  type BridgeEvent,
  type ConfigBody,
  type HealthResponse,
  type ModelsResponse,
  type PromptBody,
  type SessionSummary,
  type ToolProgress,
  type ToolRequest,
  type ToolResult,
} from "@pi-browser/shared";
import type { Logger } from "./logger";
import { BridgeServer, HttpError, type BridgeHandlers } from "./server";
import type { TokenStore } from "./token-store";

export type ClusterRole = "leader" | "follower" | "offline";

export interface PeerSessionInfo {
  clientId: string;
  sessionId: string;
  model: string | null;
  running: boolean;
  cwd: string;
}

export interface ClusterStatus {
  role: ClusterRole;
  host: string;
  port: number;
  actualPort: number;
  browserConnected: boolean;
  paired: boolean;
  devices: { id: string; label: string; createdAt: number }[];
  activeCode: { code: string; expiresAt: number } | null;
  peerCount: number;
  error: string | null;
}

export interface LocalNodeHandlers {
  getSession(): Omit<PeerSessionInfo, "clientId">;
  prompt(body: PromptBody): Promise<void>;
  steer(body: PromptBody): Promise<void>;
  abort(): Promise<void>;
  listSessions(): Promise<SessionSummary[]>;
  newSession(): Promise<{ id: string }>;
  sessionMessages(id: string): Promise<unknown[]>;
  models(): Promise<ModelsResponse>;
  setConfig(body: ConfigBody): Promise<void>;
  find(body: { query: string; tree: string; url: string; sessionId?: string }): Promise<{ matches: unknown[]; usage?: unknown }>;
  review(body: { task: string; action: string; tool: string; domain: string; screenshot?: string; sessionId?: string }): Promise<{ allow: boolean; reason?: string }>;
  onConfigSync(cfg: ConfigBody): void;
  onStatusChange(status: ClusterStatus): void;
}

export interface ClusterOptions {
  port: number;
  host: string;
  allowedHosts: string[];
  extensionIds: string[];
  piVersion: string;
  tokens: TokenStore;
  log: Logger;
  local: LocalNodeHandlers;
  /** Override IPC socket path (useful for tests). Pass null to disable clustering. */
  ipcPath?: string | null;
}

interface InflightCall {
  req: ToolRequest;
  deadlineAt: number;
  onProgress?: (msg: string) => void;
  resolve: (r: ToolResult) => void;
  reject: (e: Error) => void;
  cleanup: () => void;
  settled: boolean;
}

interface PeerConn {
  clientId: string;
  socket: net.Socket;
  session: PeerSessionInfo;
  requestIds: Set<string>;
}

type IpcMsg =
  | { type: "register"; clientId: string; session: PeerSessionInfo }
  | { type: "registered"; port: number; paired: boolean; browserConnected: boolean; config: ConfigBody }
  | { type: "session_update"; session: PeerSessionInfo }
  | { type: "bridge_event"; event: BridgeEvent }
  | { type: "config_sync"; config: ConfigBody }
  | { type: "status_push"; paired: boolean; browserConnected: boolean; peerCount: number }
  | { type: "tool_request"; request: ToolRequest }
  | { type: "adopt_request"; request: ToolRequest; remainingMs: number }
  | { type: "tool_cancel"; requestId: string }
  | { type: "tool_progress"; progress: ToolProgress }
  | { type: "tool_result"; requestId: string; result: ToolResult }
  | { type: "tool_error"; requestId: string; error: string }
  | { type: "rpc"; id: string; method: string; params?: unknown }
  | { type: "rpc_res"; id: string; ok: true; data: unknown }
  | { type: "rpc_res"; id: string; ok: false; error: string; status?: number };

export function defaultIpcPath(host: string, port: number): string {
  const hash = crypto.createHash("sha256").update(`${host}:${port}`).digest("hex").slice(0, 8);
  if (process.platform === "win32") return `\\\\.\\pipe\\pi-bb-${hash}-${port}`;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return path.join(os.tmpdir(), `pi-bb-${uid}-${hash}-${port}.sock`);
}

function writeMsg(socket: net.Socket | null | undefined, msg: IpcMsg) {
  // The IPC client can be dropped (set to null) while a follower is still awaiting a local handler.
  if (!socket || socket.destroyed || !socket.writable || socket.writableEnded) return;
  try {
    socket.write(`${JSON.stringify(msg)}\n`, (err) => {
      if (err && !socket.destroyed) socket.destroy();
    });
  } catch {
    if (!socket.destroyed) socket.destroy();
  }
}

function readLines(socket: net.Socket, onMsg: (msg: IpcMsg) => void) {
  let buf = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        onMsg(JSON.parse(line) as IpcMsg);
      } catch {
        /* ignore malformed line */
      }
    }
  });
}

/**
 * Coordinates multiple pi processes sharing one host:port.
 * One process holds the HTTP/SSE server + local IPC socket (leader); others connect as followers.
 * If any process exits (including the leader), a surviving follower promotes itself automatically.
 */
export class BridgeCluster {
  readonly clientId = crypto.randomBytes(8).toString("hex");
  private readonly ipcPath: string | null;
  private role: ClusterRole = "offline";
  private server: BridgeServer | null = null;
  private ipcServer: net.Server | null = null;
  private ipcClient: net.Socket | null = null;
  private peers = new Map<string, PeerConn>();
  private requestOwners = new Map<string, PeerConn>();
  private inflight = new Map<string, InflightCall>();
  private pendingRpcs = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private electing: Promise<void> | null = null;
  private stopped = false;
  private startError: string | null = null;
  private actualPort: number;
  private remotePaired = false;
  private remoteConnected = false;
  private remotePeerCount = 1;
  private sharedConfig: ConfigBody = {};

  constructor(private opts: ClusterOptions) {
    this.actualPort = opts.port;
    if (opts.ipcPath === null || opts.port === 0) this.ipcPath = null;
    else this.ipcPath = opts.ipcPath ?? defaultIpcPath(opts.host, opts.port);
  }

  get isReady(): boolean {
    return this.role === "leader" || this.role === "follower";
  }

  get currentRole(): ClusterRole {
    return this.role;
  }

  get port(): number {
    return this.actualPort;
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.elect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.electing?.catch(() => {});

    for (const [id, call] of this.inflight) {
      if (!call.settled) {
        call.settled = true;
        call.cleanup();
        call.reject(new Error("Bridge shut down"));
      }
      this.inflight.delete(id);
    }

    for (const [id, rpc] of this.pendingRpcs) {
      clearTimeout(rpc.timer);
      rpc.reject(new Error("Bridge shut down"));
      this.pendingRpcs.delete(id);
    }

    if (this.ipcClient) {
      const sock = this.ipcClient;
      this.ipcClient = null;
      sock.destroy();
    }

    // Free TCP port BEFORE closing IPC sockets so surviving followers win the port on their first retry.
    const srv = this.server;
    this.server = null;
    if (srv) await srv.stop();

    const ipc = this.ipcServer;
    this.ipcServer = null;
    if (ipc) {
      for (const peer of this.peers.values()) peer.socket.destroy();
      this.peers.clear();
      this.requestOwners.clear();
      await new Promise<void>((r) => ipc.close(() => r()));
      if (this.ipcPath && process.platform !== "win32") {
        fs.rmSync(this.ipcPath, { force: true });
      }
    }

    this.role = "offline";
  }

  emitEvent(event: BridgeEvent) {
    if (this.role === "leader") {
      this.server?.emit(event);
    } else if (this.role === "follower" && this.ipcClient) {
      writeMsg(this.ipcClient, { type: "bridge_event", event });
    }
  }

  updateSession() {
    if (this.role === "follower" && this.ipcClient) {
      const s = this.opts.local.getSession();
      writeMsg(this.ipcClient, { type: "session_update", session: { clientId: this.clientId, ...s } });
    }
  }

  async callTool(req: ToolRequest, signal?: AbortSignal, onProgress?: (msg: string) => void): Promise<ToolResult> {
    if (!this.isReady) {
      // If an election is currently running (mid-failover), wait briefly for it to complete.
      if (this.electing) await this.electing.catch(() => {});
      if (!this.isReady) throw new Error("Browser bridge is not running. Use /browser to check its status.");
    }

    return new Promise<ToolResult>((resolve, reject) => {
      const deadlineAt = Date.now() + req.deadlineMs;
      let timer: NodeJS.Timeout | undefined;
      const finish = (fn: () => void) => {
        const entry = this.inflight.get(req.requestId);
        if (!entry || entry.settled) return;
        entry.settled = true;
        entry.cleanup();
        this.inflight.delete(req.requestId);
        fn();
      };
      const onAbort = () => {
        if (this.role === "leader") this.server?.cancelPending(req.requestId, "Aborted");
        else if (this.role === "follower" && this.ipcClient) writeMsg(this.ipcClient, { type: "tool_cancel", requestId: req.requestId });
        finish(() => reject(new Error("Aborted")));
      };
      if (signal?.aborted) {
        reject(new Error("Aborted"));
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        if (this.role === "leader") this.server?.cancelPending(req.requestId, "Timed out");
        else if (this.role === "follower" && this.ipcClient) writeMsg(this.ipcClient, { type: "tool_cancel", requestId: req.requestId });
        finish(() => reject(new Error(`Browser did not answer within ${Math.round(req.deadlineMs / 1000)} s (tool ${req.tool})`)));
      }, req.deadlineMs);

      const entry: InflightCall = {
        req,
        deadlineAt,
        onProgress,
        resolve: (r) => finish(() => resolve(r)),
        reject: (e) => finish(() => reject(e)),
        cleanup: () => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        },
        settled: false,
      };
      this.inflight.set(req.requestId, entry);

      if (this.role === "leader" && this.server) {
        this.dispatchLeaderLocalTool(entry);
      } else if (this.role === "follower" && this.ipcClient) {
        writeMsg(this.ipcClient, { type: "tool_request", request: req });
      } else {
        entry.reject(new Error("Browser bridge is not running"));
      }
    });
  }

  forwardToolProgress(p: ToolProgress) {
    const local = this.inflight.get(p.requestId);
    if (local) local.onProgress?.(p.message);
    const peer = this.requestOwners.get(p.requestId);
    if (peer) writeMsg(peer.socket, { type: "tool_progress", progress: p });
  }

  async getStatus(): Promise<ClusterStatus> {
    if (this.role === "leader" && this.server) {
      return {
        role: "leader",
        host: this.server.host,
        port: this.opts.port,
        actualPort: this.server.port,
        browserConnected: this.server.connected,
        paired: this.opts.tokens.paired,
        devices: this.opts.tokens.listDevices(),
        activeCode: this.opts.tokens.activeCode(),
        peerCount: 1 + this.peers.size,
        error: null,
      };
    }
    if (this.role === "follower" && this.ipcClient) {
      try {
        return await this.rpcToLeader<ClusterStatus>("status");
      } catch {
        /* fall through */
      }
    }
    return {
      role: this.role,
      host: this.opts.host,
      port: this.opts.port,
      actualPort: this.actualPort,
      browserConnected: this.remoteConnected,
      paired: this.opts.tokens.paired || this.remotePaired,
      devices: this.opts.tokens.listDevices(),
      activeCode: null,
      peerCount: this.remotePeerCount,
      error: this.startError,
    };
  }

  async createPairingCode(): Promise<{ code: string; expiresAt: number }> {
    if (this.role === "leader") return this.opts.tokens.createPairingCode();
    if (this.role === "follower" && this.ipcClient) return this.rpcToLeader("pair_create");
    throw new Error("Browser bridge is not running.");
  }

  async revoke(deviceId?: string): Promise<number> {
    if (this.role === "leader") {
      const n = this.opts.tokens.revoke(deviceId);
      this.broadcastStatusPush();
      return n;
    }
    if (this.role === "follower" && this.ipcClient) return this.rpcToLeader("pair_revoke", { deviceId });
    throw new Error("Browser bridge is not running.");
  }

  statusSummary(): ClusterStatus {
    return {
      role: this.role,
      host: this.server?.host ?? this.opts.host,
      port: this.opts.port,
      actualPort: this.actualPort,
      browserConnected: this.role === "leader" ? !!this.server?.connected : this.remoteConnected,
      paired: this.role === "leader" ? this.opts.tokens.paired : this.opts.tokens.paired || this.remotePaired,
      devices: this.opts.tokens.listDevices(),
      activeCode: this.role === "leader" ? this.opts.tokens.activeCode() : null,
      peerCount: this.role === "leader" ? 1 + this.peers.size : this.remotePeerCount,
      error: this.startError,
    };
  }

  // ---- election & failover -------------------------------------------------------------------------------------

  private elect(): Promise<void> {
    if (this.electing) return this.electing;
    const p = this.runElection().finally(() => {
      if (this.electing === p) this.electing = null;
    });
    this.electing = p;
    return p;
  }

  private async runElection(): Promise<void> {
    const maxAttempts = this.ipcPath ? 20 : 1;
    for (let attempt = 0; attempt < maxAttempts && !this.stopped; attempt++) {
      this.opts.tokens.reloadIfChanged();
      const srv = this.buildServer();
      try {
        await srv.start();
        if (this.stopped) {
          await srv.stop();
          return;
        }
        await this.becomeLeader(srv);
        return;
      } catch (e: any) {
        if (e?.code !== "EADDRINUSE" || !this.ipcPath) {
          this.role = "offline";
          this.startError =
            e?.code === "EADDRINUSE"
              ? `Port ${this.opts.port} is in use. Use --browser-port.`
              : e?.code === "EADDRNOTAVAIL"
                ? `Address ${this.opts.host} is not available on this machine. Check --browser-host / "host".`
                : String(e?.message ?? e);
          this.opts.local.onStatusChange(this.statusSummary());
          return;
        }
        // Port is already held by another pi instance -> connect as follower.
        const connected = await this.tryConnectFollower();
        if (connected || this.stopped) return;
        // Brief backoff while an old leader finishes shutting down or a new leader initializes its IPC socket.
        await new Promise((r) => setTimeout(r, 25 + Math.floor(Math.random() * 45)));
      }
    }
    if (!this.stopped) {
      this.role = "offline";
      this.startError = `Could not bind or connect to bridge on ${bridgeBaseUrl(this.opts.host, this.opts.port)}`;
      this.opts.local.onStatusChange(this.statusSummary());
    }
  }

  private async becomeLeader(srv: BridgeServer) {
    this.server = srv;
    this.actualPort = srv.port;
    this.startError = null;
    this.role = "leader";

    if (this.ipcPath) {
      await this.startIpcServer(this.ipcPath);
    }

    // Re-adopt any in-flight tool calls owned by this process (after promoting from follower).
    for (const entry of this.inflight.values()) {
      if (entry.settled) continue;
      const remainingMs = Math.max(1000, entry.deadlineAt - Date.now());
      this.server
        .adoptPending(entry.req, remainingMs)
        .then((res) => entry.resolve(res))
        .catch((err) => entry.reject(err instanceof Error ? err : new Error(String(err))));
    }

    const s = this.opts.local.getSession();
    this.server.emit({
      type: "hello",
      sessionId: s.sessionId,
      model: s.model,
      bridgeVersion: BRIDGE_VERSION,
      running: s.running,
    });
    this.opts.local.onStatusChange(this.statusSummary());
  }

  private async startIpcServer(ipcPath: string) {
    if (process.platform !== "win32") {
      fs.rmSync(ipcPath, { force: true });
    }
    const ipc = net.createServer((socket) => this.handlePeerSocket(socket));
    await new Promise<void>((resolve, reject) => {
      ipc.once("error", reject);
      ipc.listen(ipcPath, () => {
        ipc.off("error", reject);
        ipc.on("error", () => {
          /* ignore transient IPC server errors after startup */
        });
        resolve();
      });
    });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(ipcPath, 0o600);
      } catch {
        /* ignore */
      }
    }
    this.ipcServer = ipc;
  }

  private tryConnectFollower(): Promise<boolean> {
    if (!this.ipcPath || this.stopped) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const sock = net.createConnection(this.ipcPath!);
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok) sock.destroy();
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), 1500);

      sock.on("error", () => {
        if (!settled) done(false);
        else if (!sock.destroyed) sock.destroy();
      });
      sock.once("connect", () => {
        const s = this.opts.local.getSession();
        writeMsg(sock, { type: "register", clientId: this.clientId, session: { clientId: this.clientId, ...s } });
      });

      readLines(sock, (msg) => {
        if (!settled) {
          if (msg.type === "registered") {
            this.ipcClient = sock;
            this.role = "follower";
            this.actualPort = msg.port;
            this.remotePaired = msg.paired;
            this.remoteConnected = msg.browserConnected;
            this.startError = null;
            this.opts.local.onConfigSync(msg.config);
            this.onFollowerConnected();
            done(true);
          }
          return;
        }
        this.handleLeaderMessage(msg);
      });

      sock.on("close", () => {
        if (!settled) {
          done(false);
          return;
        }
        if (this.ipcClient === sock) {
          this.ipcClient = null;
          for (const [id, rpc] of this.pendingRpcs) {
            clearTimeout(rpc.timer);
            rpc.reject(new Error("Bridge leader disconnected"));
            this.pendingRpcs.delete(id);
          }
          if (!this.stopped) {
            this.role = "offline";
            this.opts.local.onStatusChange(this.statusSummary());
            void this.elect();
          }
        }
      });
    });
  }

  private onFollowerConnected() {
    // Re-register any in-flight tool calls with the new leader.
    if (this.ipcClient) {
      for (const entry of this.inflight.values()) {
        if (entry.settled) continue;
        const remainingMs = Math.max(1000, entry.deadlineAt - Date.now());
        writeMsg(this.ipcClient, { type: "adopt_request", request: entry.req, remainingMs });
      }
      const s = this.opts.local.getSession();
      writeMsg(this.ipcClient, {
        type: "bridge_event",
        event: { type: "hello", sessionId: s.sessionId, model: s.model, bridgeVersion: BRIDGE_VERSION, running: s.running },
      });
    }
    this.opts.local.onStatusChange(this.statusSummary());
  }

  // ---- leader <-> follower IPC ---------------------------------------------------------------------------------

  private handlePeerSocket(socket: net.Socket) {
    let peer: PeerConn | null = null;
    socket.on("error", () => {
      if (!socket.destroyed) socket.destroy();
    });
    readLines(socket, (msg) => {
      if (msg.type === "register") {
        peer = { clientId: msg.clientId, socket, session: msg.session, requestIds: new Set() };
        this.peers.set(msg.clientId, peer);
        writeMsg(socket, {
          type: "registered",
          port: this.server?.port ?? this.opts.port,
          paired: this.opts.tokens.paired,
          browserConnected: !!this.server?.connected,
          config: this.sharedConfig,
        });
        this.broadcastStatusPush();
        this.opts.local.onStatusChange(this.statusSummary());
        return;
      }
      if (!peer) return;
      switch (msg.type) {
        case "session_update":
          peer.session = msg.session;
          break;
        case "bridge_event":
          this.server?.emit(msg.event);
          break;
        case "tool_request":
          this.handleFollowerToolRequest(peer, msg.request, true);
          break;
        case "adopt_request":
          this.handleFollowerToolRequest(peer, msg.request, false, msg.remainingMs);
          break;
        case "tool_cancel":
          this.server?.cancelPending(msg.requestId, "Aborted");
          break;
        case "rpc":
          void this.handleLeaderRpc(peer, msg.id, msg.method, msg.params);
          break;
        case "rpc_res":
          this.resolvePendingRpc(msg);
          break;
      }
    });

    socket.on("close", () => {
      if (!peer) return;
      this.peers.delete(peer.clientId);
      for (const reqId of peer.requestIds) {
        this.requestOwners.delete(reqId);
        this.server?.cancelPending(reqId, "Pi session closed");
      }
      peer.requestIds.clear();
      this.broadcastStatusPush();
      this.opts.local.onStatusChange(this.statusSummary());
    });
  }

  private handleFollowerToolRequest(peer: PeerConn, req: ToolRequest, isNew: boolean, remainingMs?: number) {
    if (!this.server) {
      writeMsg(peer.socket, { type: "tool_error", requestId: req.requestId, error: "Bridge not running" });
      return;
    }
    peer.requestIds.add(req.requestId);
    this.requestOwners.set(req.requestId, peer);
    const p = isNew ? this.server.requestTool(req) : this.server.adoptPending(req, remainingMs ?? req.deadlineMs);
    p.then(
      (result) => {
        peer.requestIds.delete(req.requestId);
        this.requestOwners.delete(req.requestId);
        writeMsg(peer.socket, { type: "tool_result", requestId: req.requestId, result });
      },
      (err) => {
        peer.requestIds.delete(req.requestId);
        this.requestOwners.delete(req.requestId);
        if (this.stopped) return;
        writeMsg(peer.socket, { type: "tool_error", requestId: req.requestId, error: err instanceof Error ? err.message : String(err) });
      },
    );
  }

  private handleLeaderMessage(msg: IpcMsg) {
    switch (msg.type) {
      case "config_sync":
        this.opts.local.onConfigSync(msg.config);
        break;
      case "status_push":
        this.remotePaired = msg.paired;
        this.remoteConnected = msg.browserConnected;
        this.remotePeerCount = msg.peerCount;
        this.opts.local.onStatusChange(this.statusSummary());
        break;
      case "tool_progress":
        this.inflight.get(msg.progress.requestId)?.onProgress?.(msg.progress.message);
        break;
      case "tool_result":
        this.inflight.get(msg.requestId)?.resolve(msg.result);
        break;
      case "tool_error":
        this.inflight.get(msg.requestId)?.reject(new Error(msg.error));
        break;
      case "rpc":
        void this.handleFollowerRpc(msg.id, msg.method, msg.params);
        break;
      case "rpc_res":
        this.resolvePendingRpc(msg);
        break;
    }
  }

  private dispatchLeaderLocalTool(entry: InflightCall) {
    if (!this.server) return;
    this.server.requestTool(entry.req).then(
      (res) => entry.resolve(res),
      (err) => entry.reject(err instanceof Error ? err : new Error(String(err))),
    );
  }

  private broadcastStatusPush() {
    if (this.role !== "leader") return;
    const msg: IpcMsg = {
      type: "status_push",
      paired: this.opts.tokens.paired,
      browserConnected: !!this.server?.connected,
      peerCount: 1 + this.peers.size,
    };
    for (const peer of this.peers.values()) writeMsg(peer.socket, msg);
  }

  // ---- RPC helpers ----------------------------------------------------------------------------------------------

  private rpcToLeader<T>(method: string, params?: unknown, timeoutMs = 15_000): Promise<T> {
    if (!this.ipcClient) return Promise.reject(new Error("Not connected to bridge leader"));
    return this.sendRpc<T>(this.ipcClient, method, params, timeoutMs);
  }

  private sendRpc<T>(socket: net.Socket, method: string, params: unknown, timeoutMs = 120_000): Promise<T> {
    const id = crypto.randomBytes(8).toString("hex");
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`Bridge RPC ${method} timed out`));
      }, timeoutMs);
      this.pendingRpcs.set(id, { resolve, reject, timer });
      writeMsg(socket, { type: "rpc", id, method, params });
    });
  }

  private resolvePendingRpc(msg: Extract<IpcMsg, { type: "rpc_res" }>) {
    const p = this.pendingRpcs.get(msg.id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pendingRpcs.delete(msg.id);
    if (msg.ok) p.resolve(msg.data);
    else p.reject(msg.status ? new HttpError(msg.status, msg.error) : new Error(msg.error));
  }

  private async handleLeaderRpc(peer: PeerConn, id: string, method: string, params: any) {
    try {
      let data: unknown;
      switch (method) {
        case "status":
          data = await this.getStatus();
          break;
        case "pair_create":
          data = this.opts.tokens.createPairingCode();
          break;
        case "pair_revoke":
          data = this.opts.tokens.revoke(params?.deviceId);
          this.broadcastStatusPush();
          break;
        default:
          throw new Error(`Unknown RPC method: ${method}`);
      }
      writeMsg(peer.socket, { type: "rpc_res", id, ok: true, data });
    } catch (e: any) {
      writeMsg(peer.socket, { type: "rpc_res", id, ok: false, error: String(e?.message ?? e), status: e instanceof HttpError ? e.status : undefined });
    }
  }

  private async handleFollowerRpc(id: string, method: string, params: any) {
    if (!this.ipcClient) return;
    try {
      let data: unknown;
      switch (method) {
        case "find":
          data = await this.opts.local.find(params);
          break;
        case "review":
          data = await this.opts.local.review(params);
          break;
        case "prompt":
          data = await this.opts.local.prompt(params);
          break;
        case "steer":
          data = await this.opts.local.steer(params);
          break;
        case "abort":
          data = await this.opts.local.abort();
          break;
        default:
          throw new Error(`Unknown follower RPC: ${method}`);
      }
      writeMsg(this.ipcClient, { type: "rpc_res", id, ok: true, data });
    } catch (e: any) {
      writeMsg(this.ipcClient, { type: "rpc_res", id, ok: false, error: String(e?.message ?? e), status: e instanceof HttpError ? e.status : undefined });
    }
  }

  private findPeerBySession(sessionId?: string): PeerConn | undefined {
    if (!sessionId || sessionId === "none") return undefined;
    for (const p of this.peers.values()) {
      if (p.session.sessionId === sessionId) return p;
    }
    return undefined;
  }

  private buildServer(): BridgeServer {
    const handlers: BridgeHandlers = {
      health: () => {
        const s = this.opts.local.getSession();
        return { bridgeVersion: BRIDGE_VERSION, piVersion: this.opts.piVersion, model: s.model, sessionId: s.sessionId, running: s.running };
      },
      prompt: async (body) => {
        const peer = this.findPeerBySession(body.sessionId);
        if (peer) await this.sendRpc(peer.socket, "prompt", body, 30_000);
        else await this.opts.local.prompt(body);
      },
      steer: async (body) => {
        const peer = this.findPeerBySession(body.sessionId);
        if (peer) await this.sendRpc(peer.socket, "steer", body, 30_000);
        else await this.opts.local.steer(body);
      },
      abort: async (body) => {
        const peer = this.findPeerBySession(body?.sessionId);
        if (peer) await this.sendRpc(peer.socket, "abort", undefined, 15_000);
        else if (!body?.sessionId || body.sessionId === this.opts.local.getSession().sessionId) await this.opts.local.abort();
      },
      listSessions: () => this.opts.local.listSessions(),
      newSession: () => this.opts.local.newSession(),
      sessionMessages: (id) => this.opts.local.sessionMessages(id),
      models: () => this.opts.local.models(),
      setConfig: async (body) => {
        if (body.javascriptTool !== undefined) this.sharedConfig = { ...this.sharedConfig, javascriptTool: body.javascriptTool };
        if (body.permissionMode !== undefined) this.sharedConfig = { ...this.sharedConfig, permissionMode: body.permissionMode };
        await this.opts.local.setConfig(body);
        for (const peer of this.peers.values()) writeMsg(peer.socket, { type: "config_sync", config: this.sharedConfig });
      },
      toolProgress: (p) => this.forwardToolProgress(p),
      find: async (body) => {
        const peer = this.findPeerBySession(body.sessionId);
        if (peer) return this.sendRpc(peer.socket, "find", body, 120_000);
        return this.opts.local.find(body);
      },
      review: async (body) => {
        const peer = this.findPeerBySession(body.sessionId);
        if (peer) return this.sendRpc(peer.socket, "review", body, 120_000);
        return this.opts.local.review(body);
      },
      onClientConnected: () => {
        this.opts.log.debug("client connected");
        this.broadcastStatusPush();
        this.opts.local.onStatusChange(this.statusSummary());
      },
    };
    return new BridgeServer({
      port: this.opts.port,
      host: this.opts.host,
      allowedHosts: this.opts.allowedHosts,
      extensionIds: this.opts.extensionIds,
      tokens: this.opts.tokens,
      log: this.opts.log,
      handlers,
    });
  }
}
