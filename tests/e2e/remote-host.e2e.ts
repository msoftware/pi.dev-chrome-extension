import { expect, test, type Page } from "@playwright/test";
import http from "node:http";
import { FakePi, launch, openPanel, pairViaPanel, tabIdOf, type Env } from "./helpers";

// Configurable bridge host: CSP, options field, warning, reconnect, pairing over a non-loopback name.
// 127.0.0.2 routes to this machine but is not one of the loopback names (127.0.0.1, localhost, ::1),
// so it stands in for a Tailscale/VPN address. The old CSP (127.0.0.1/localhost only) blocks it.
const REMOTE = "127.0.0.2";

let env: Env;
let remote: FakePi;
let options: Page;
const seenHosts: string[] = [];

test.beforeAll(async () => {
  env = await launch({ settings: { permissionMode: "ask" } });
  remote = new FakePi();
  await remote.start(0, { host: "0.0.0.0", allowedHosts: [REMOTE] });
  const s = remote.server as any;
  const check = s.checkHostAndOrigin.bind(s);
  s.checkHostAndOrigin = (req: http.IncomingMessage, p: string) => {
    seenHosts.push(String(req.headers.host));
    return check(req, p);
  };
  options = await env.ctx.newPage();
  await options.goto(`chrome-extension://${env.extId}/options.html`);
});
test.afterAll(async () => {
  await remote?.stop();
  await env?.close();
});

async function fetchStatus(page: Page, url: string): Promise<number | string> {
  return page.evaluate(async (u) => {
    try {
      return (await fetch(u, { cache: "no-store" })).status;
    } catch (e) {
      return `blocked: ${String(e)}`;
    }
  }, url);
}

test("CSP: extension pages may reach a non-loopback IPv4 host and an IPv6 literal", async () => {
  expect(await fetchStatus(options, `http://${REMOTE}:${remote.server.port}/v1/health`)).toBe(200);
  const v6 = new FakePi();
  try {
    await v6.start(0, { host: "::1" });
  } catch (e: any) {
    test.skip(true, `no IPv6 loopback here: ${e?.code ?? e}`);
  }
  try {
    expect(await fetchStatus(options, `http://[::1]:${v6.server.port}/v1/health`)).toBe(200);
  } finally {
    await v6.stop();
  }
});

test("a foreign Host header is refused with 403 (API-08)", async () => {
  const status = await new Promise<number>((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: remote.server.port, path: "/v1/health", headers: { Host: `evil.example:${remote.server.port}` } }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    r.on("error", reject);
    r.end();
  });
  expect(status).toBe(403);
});

test("host set in the options: warning, automatic reconnect, pairing and connection to the remote name", async () => {
  await env.sw.evaluate(async (p) => {
    const cur = ((await chrome.storage.local.get("settings")).settings ?? {}) as object;
    await chrome.storage.local.set({ settings: { ...cur, port: p } });
  }, remote.server.port);
  await options.reload();
  const field = options.getByTestId("opt-host");
  await expect(field).toHaveValue("127.0.0.1");
  await expect(options.getByTestId("opt-host-warning")).toHaveCount(0);

  // invalid input falls back to the default
  await field.fill("http://evil.example:80");
  await field.press("Enter");
  await expect(field).toHaveValue("127.0.0.1");

  await field.fill(` ${REMOTE} `);
  await field.press("Enter");
  await expect(field).toHaveValue(REMOTE);
  await expect(options.getByTestId("opt-host-warning")).toBeVisible();
  expect(await env.sw.evaluate(async () => (await chrome.storage.local.get("settings")).settings.host)).toBe(REMOTE);

  const page = await env.ctx.newPage();
  await page.goto(`${env.site.a}/index.html`);
  const panel = await openPanel(env, await tabIdOf(env, page));
  await expect(panel.getByTestId("remote-host-warning")).toBeVisible();
  await expect(panel.getByTestId("remote-host-warning")).toContainText(REMOTE);
  await expect(panel.getByTestId("status")).toHaveText(/Pairing required|Kopplung nötig/, { timeout: 20_000 });
  await pairViaPanel({ ...env, pi: remote }, panel);
  await expect(panel.getByTestId("status")).toHaveText(/Connected|Verbunden/, { timeout: 20_000 });
  expect(remote.server.connected).toBe(true);
  expect(seenHosts).toContain(`${REMOTE}:${remote.server.port}`);

  // back to loopback: the warning disappears and the connection is rebuilt against 127.0.0.1
  const before = seenHosts.length;
  await field.fill("localhost");
  await field.press("Enter");
  await expect(options.getByTestId("opt-host-warning")).toHaveCount(0);
  await expect(panel.getByTestId("remote-host-warning")).toHaveCount(0);
  await expect.poll(() => seenHosts.slice(before).some((h) => h === `localhost:${remote.server.port}`), { timeout: 20_000 }).toBe(true);
});
