import { describe, expect, it } from "vitest";
import { resolveConfig } from "../../packages/bridge/src/config";
import { EXTENSION_ID, KNOWN_EXTENSION_IDS, STORE_EXTENSION_IDS } from "@pi-browser/shared";

describe("bridge config: accepted extension IDs (API-08)", () => {
  it("accepts the fixed development ID and the Chrome Web Store build by default", () => {
    expect(STORE_EXTENSION_IDS).toEqual(["kkkejmcjfgbmfpbefbpfdmkciaopeegh"]);
    for (const id of KNOWN_EXTENSION_IDS) expect(id).toMatch(/^[a-p]{32}$/);
    const c = resolveConfig(undefined, undefined, {});
    expect(c.extensionIds).toEqual([EXTENSION_ID, "kkkejmcjfgbmfpbefbpfdmkciaopeegh"]);
  });
  it("extra IDs from the config file are added, not replacing the built-in ones", () => {
    const c = resolveConfig(undefined, undefined, { extensionIds: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] });
    expect(c.extensionIds).toEqual([EXTENSION_ID, "kkkejmcjfgbmfpbefbpfdmkciaopeegh", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]);
  });
});

describe("bridge config: host and allowedHosts (API-04)", () => {
  it("defaults to loopback with no extra Host names", () => {
    const c = resolveConfig(undefined, undefined, {});
    expect(c.host).toBe("127.0.0.1");
    expect(c.port).toBe(47823);
    expect(c.allowedHosts).toEqual([]);
    expect(c.warnings).toEqual([]);
  });
  it("flag beats config file beats default", () => {
    expect(resolveConfig(undefined, undefined, { host: "100.64.1.2" }).host).toBe("100.64.1.2");
    expect(resolveConfig(undefined, "0.0.0.0", { host: "100.64.1.2" }).host).toBe("0.0.0.0");
    expect(resolveConfig(undefined, "[::]", {}).host).toBe("::");
    expect(resolveConfig(undefined, true, { host: "box.test" }).host).toBe("box.test"); // flag without value
  });
  it("invalid values fall through to the next level and are reported", () => {
    const a = resolveConfig(undefined, "http://0.0.0.0", { host: "100.64.1.2" });
    expect(a.host).toBe("100.64.1.2");
    expect(a.warnings.join("\n")).toMatch(/--browser-host/);
    const b = resolveConfig(undefined, "0.0.0.0:80", { host: "x:1" });
    expect(b.host).toBe("127.0.0.1");
    expect(b.warnings).toHaveLength(2);
  });
  it("normalizes allowedHosts and drops invalid entries", () => {
    const c = resolveConfig(undefined, undefined, { allowedHosts: ["100.64.1.2", " Box.TS.net ", "[FD7A::1]", "http://x", "100.64.1.2"] });
    expect(c.allowedHosts).toEqual(["100.64.1.2", "box.ts.net", "fd7a::1"]);
    expect(c.warnings).toHaveLength(1);
    expect(resolveConfig(undefined, undefined, { allowedHosts: "100.64.1.2" as any }).allowedHosts).toEqual([]);
  });
});
