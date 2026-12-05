import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { EXTENSION_ID, type ToolResult } from "@pi-browser/shared";
import { BridgeCluster, type ClusterStatus } from "../../packages/bridge/src/cluster";
import { Logger } from "../../packages/bridge/src/logger";
import { TokenStore } from "../../packages/bridge/src/token-store";

const ORIGIN = `chrome-extension://${EXTENSION_ID}`;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function httpJson(port: number, method: string, p: string, headers: Record<string, string> = {}, body?: unknown) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: p,
        method,
        headers: {
          Origin: ORIGIN,
          ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : {} });
        });
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

function connectFakeExtension(port: number, token: string, onRequest: (req: any) => Promise<void> | void) {
  const received: any[] = [];
  const req = http.request({
    host: "127.0.0.1",
    port,
    path: "/v1/events",
    headers: { Authorization: `Bearer ${token}`, Origin: ORIGIN },
  });
  let buf = "";
  let resRef: http.IncomingMessage | null = null;
  req.on("response", (res) => {
    resRef = res;
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const m = /data: (.*)/.exec(block);
        if (!m) continue;
        const ev = JSON.parse(m[1]);
        received.push(ev);
        if (ev.type === "tool_request") void onRequest(ev.request);
      }
    });
  });
  req.on("error", () => {});
  req.end();
  return {
    received,
    close: () => {
      resRef?.destroy();
      req.destroy();
    },
  };
}

async function until(fn: () => boolean | Promise<boolean>, ms = 3000) {
  const start = Date.now();
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

const cleanupFns: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanupFns.length) {
    const fn = cleanupFns.pop()!;
    await fn().catch(() => {});
  }
});

function makeNode(port: number, ipcPath: string, tokenFile: string, sessionId: string, statuses: ClusterStatus[] = []) {
  const tokens = new TokenStore(tokenFile);
  const node = new BridgeCluster({
    port,
    host: "127.0.0.1",
    allowedHosts: [],
    extensionIds: [EXTENSION_ID],
    piVersion: "test",
    tokens,
    log: new Logger(false),
    ipcPath,
    local: {
      getSession: () => ({ sessionId, model: "test/model", running: false, cwd: "/tmp" }),
      prompt: async () => {},
      steer: async () => {},
      abort: async () => {},
      listSessions: async () => [],
      newSession: async () => ({ id: "new" }),
      sessionMessages: async () => [],
      models: async () => ({ models: [], thinkingLevels: [], current: { model: null, thinkingLevel: "off" } }),
      setConfig: async () => {},
      find: async ({ query }) => ({ matches: [{ ref: "ref_1", why: `${sessionId}:${query}` }] }),
      review: async () => ({ allow: true }),
      onConfigSync: () => {},
      onStatusChange: (st) => statuses.push(st),
    },
  });
  cleanupFns.push(() => node.stop());
  return node;
}

describe("BridgeCluster multi-process & failover", () => {
  it("allows multiple pi nodes to share one port and survives closing any terminal in any order", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cluster-"));
    cleanupFns.push(async () => fs.rmSync(tmp, { recursive: true, force: true }));
    const port = await freePort();
    const ipcPath = path.join(tmp, "bridge.sock");
    const tokenFile = path.join(tmp, "tokens.json");

    const n1 = makeNode(port, ipcPath, tokenFile, "sess_1");
    const n2 = makeNode(port, ipcPath, tokenFile, "sess_2");
    const n3 = makeNode(port, ipcPath, tokenFile, "sess_3");

    await n1.start();
    await n2.start();
    await n3.start();

    expect(n1.currentRole).toBe("leader");
    expect(n2.currentRole).toBe("follower");
    expect(n3.currentRole).toBe("follower");

    // Pairing works from a follower node.
    const { code } = await n2.createPairingCode();
    const pairRes = await httpJson(port, "POST", "/v1/pair", {}, { code, label: "Chrome" });
    expect(pairRes.status).toBe(200);
    const token = pairRes.body.token as string;

    const ext1 = connectFakeExtension(port, token, async (req) => {
      const result: ToolResult = { requestId: req.requestId, ok: true, content: [{ type: "text", text: `ok:${req.sessionId}` }] };
      await httpJson(port, "POST", "/v1/tool-results", { Authorization: `Bearer ${token}` }, result);
    });
    cleanupFns.push(async () => ext1.close());
    await until(() => ext1.received.some((e) => e.type === "hello"));

    // All 3 sessions execute browser tools concurrently with their own sessionId.
    const [r1, r2, r3] = await Promise.all([
      n1.callTool({ requestId: "r1", toolCallId: "c1", tool: "tabs_context", args: {}, sessionId: "sess_1", deadlineMs: 5000 }),
      n2.callTool({ requestId: "r2", toolCallId: "c2", tool: "tabs_context", args: {}, sessionId: "sess_2", deadlineMs: 5000 }),
      n3.callTool({ requestId: "r3", toolCallId: "c3", tool: "tabs_context", args: {}, sessionId: "sess_3", deadlineMs: 5000 }),
    ]);
    expect((r1.content[0] as any).text).toBe("ok:sess_1");
    expect((r2.content[0] as any).text).toBe("ok:sess_2");
    expect((r3.content[0] as any).text).toBe("ok:sess_3");

    // Close the leader (n1): one of n2/n3 promotes automatically, the other stays connected as follower.
    await n1.stop();
    await until(() => (n2.currentRole === "leader" && n3.currentRole === "follower") || (n3.currentRole === "leader" && n2.currentRole === "follower"));

    const ext2 = connectFakeExtension(port, token, async (req) => {
      const result: ToolResult = { requestId: req.requestId, ok: true, content: [{ type: "text", text: `after1:${req.sessionId}` }] };
      await httpJson(port, "POST", "/v1/tool-results", { Authorization: `Bearer ${token}` }, result);
    });
    cleanupFns.push(async () => ext2.close());
    await until(() => ext2.received.some((e) => e.type === "hello"));

    const [r2b, r3b] = await Promise.all([
      n2.callTool({ requestId: "r2b", toolCallId: "c2b", tool: "tabs_context", args: {}, sessionId: "sess_2", deadlineMs: 5000 }),
      n3.callTool({ requestId: "r3b", toolCallId: "c3b", tool: "tabs_context", args: {}, sessionId: "sess_3", deadlineMs: 5000 }),
    ]);
    expect((r2b.content[0] as any).text).toBe("after1:sess_2");
    expect((r3b.content[0] as any).text).toBe("after1:sess_3");

    // Close whichever node is currently the leader (n2 or n3); the last surviving node becomes leader and still works.
    const currentLeader = n2.currentRole === "leader" ? n2 : n3;
    const survivor = currentLeader === n2 ? n3 : n2;
    const survivorSid = survivor === n2 ? "sess_2" : "sess_3";
    await currentLeader.stop();
    await until(() => survivor.currentRole === "leader");

    const ext3 = connectFakeExtension(port, token, async (req) => {
      const result: ToolResult = { requestId: req.requestId, ok: true, content: [{ type: "text", text: `last:${req.sessionId}` }] };
      await httpJson(port, "POST", "/v1/tool-results", { Authorization: `Bearer ${token}` }, result);
    });
    cleanupFns.push(async () => ext3.close());
    await until(() => ext3.received.some((e) => e.type === "hello"));

    const rLast = await survivor.callTool({ requestId: "rLast", toolCallId: "cLast", tool: "tabs_context", args: {}, sessionId: survivorSid, deadlineMs: 5000 });
    expect((rLast.content[0] as any).text).toBe(`last:${survivorSid}`);
  });

  it("completes an in-flight follower tool call when the leader stops mid-request", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cluster-inflight-"));
    cleanupFns.push(async () => fs.rmSync(tmp, { recursive: true, force: true }));
    const port = await freePort();
    const ipcPath = path.join(tmp, "bridge.sock");
    const tokenFile = path.join(tmp, "tokens.json");

    const n1 = makeNode(port, ipcPath, tokenFile, "sess_1");
    const n2 = makeNode(port, ipcPath, tokenFile, "sess_2");
    await n1.start();
    await n2.start();

    const { code } = await n1.createPairingCode();
    const { body } = await httpJson(port, "POST", "/v1/pair", {}, { code, label: "Chrome" });
    const token = body.token as string;

    let seenReq: any = null;
    const ext = connectFakeExtension(port, token, (req) => {
      seenReq = req;
    });
    cleanupFns.push(async () => ext.close());
    await until(() => ext.received.some((e) => e.type === "hello"));

    // Follower starts a tool call.
    const pendingTool = n2.callTool({ requestId: "req_inflight", toolCallId: "c_in", tool: "computer", args: { action: "screenshot" }, sessionId: "sess_2", deadlineMs: 5000 });
    await until(() => seenReq?.requestId === "req_inflight");

    // Leader shuts down before Chrome posts the tool result.
    await n1.stop();
    await until(() => n2.currentRole === "leader");

    // Chrome posts the tool result to the promoted follower on the same port.
    const postRes = await httpJson(
      port,
      "POST",
      "/v1/tool-results",
      { Authorization: `Bearer ${token}` },
      { requestId: "req_inflight", ok: true, content: [{ type: "text", text: "survived_failover" }] },
    );
    expect(postRes.status).toBe(200);

    const finalRes = await pendingTool;
    expect((finalRes.content[0] as any).text).toBe("survived_failover");
  });

  it("survives abrupt peer disconnects and EPIPE errors during status broadcast", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cluster-epipe-"));
    cleanupFns.push(async () => fs.rmSync(tmp, { recursive: true, force: true }));
    const port = await freePort();
    const ipcPath = path.join(tmp, "bridge.sock");
    const tokenFile = path.join(tmp, "tokens.json");

    const leader = makeNode(port, ipcPath, tokenFile, "sess_leader");
    await leader.start();
    expect(leader.currentRole).toBe("leader");

    // Connect two raw IPC peers and register them.
    const connectRawPeer = async (clientId: string) => {
      const sock = net.createConnection(ipcPath);
      await new Promise<void>((resolve, reject) => {
        sock.once("error", reject);
        sock.once("connect", () => {
          sock.off("error", reject);
          sock.on("error", () => {});
          sock.write(`${JSON.stringify({ type: "register", clientId, session: { clientId, sessionId: clientId, model: "test", running: false, cwd: "/tmp" } })}\n`);
          resolve();
        });
      });
      await new Promise<void>((resolve) => {
        let buf = "";
        const onData = (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          if (buf.includes('"registered"')) {
            sock.off("data", onData);
            resolve();
          }
        };
        sock.on("data", onData);
      });
      return sock;
    };

    const p1 = await connectRawPeer("raw_peer_1");
    const p2 = await connectRawPeer("raw_peer_2");
    cleanupFns.push(async () => {
      p1.destroy();
      p2.destroy();
    });

    // Simulate EPIPE emitted directly on a leader-side peer socket while broadcasting.
    const peersMap = (leader as any).peers as Map<string, { socket: net.Socket }>;
    await until(() => peersMap.size === 2);
    const serverSidePeer2 = peersMap.get("raw_peer_2")!.socket;

    // Destroy both peers simultaneously and emit an EPIPE error on the server-side socket.
    p1.destroy();
    p2.destroy();
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" });
    serverSidePeer2.emit("error", epipe);

    await until(() => peersMap.size === 0);
    expect(leader.currentRole).toBe("leader");
    expect(leader.isReady).toBe(true);
  });
});
