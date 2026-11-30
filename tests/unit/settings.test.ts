import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, getSettings } from "../../extension/src/common/storage";

function mockChrome(local: Record<string, unknown>, managed: Record<string, unknown>) {
  (globalThis as any).chrome = {
    storage: {
      local: { get: async (k: string) => (k in local ? { [k]: local[k] } : {}) },
      managed: { get: async () => managed },
    },
  };
}
afterEach(() => {
  delete (globalThis as any).chrome;
});

describe("settings: bridge host (EXT-05)", () => {
  it("defaults to 127.0.0.1", async () => {
    mockChrome({}, {});
    expect(DEFAULT_SETTINGS.host).toBe("127.0.0.1");
    const s = await getSettings();
    expect(s.host).toBe("127.0.0.1");
    expect(s.port).toBe(47823);
  });
  it("uses the user setting, normalized", async () => {
    mockChrome({ settings: { host: " Box.TS.net " } }, {});
    expect((await getSettings()).host).toBe("box.ts.net");
    mockChrome({ settings: { host: "[FD7A::1]" } }, {});
    expect((await getSettings()).host).toBe("fd7a::1");
  });
  it("invalid user input falls back to the default", async () => {
    for (const bad of ["http://100.64.1.2", "100.64.1.2:47823", "box/x", "", 7]) {
      mockChrome({ settings: { host: bad } }, {});
      expect((await getSettings()).host, String(bad)).toBe("127.0.0.1");
    }
  });
  it("policy bridgeHost beats the user setting", async () => {
    mockChrome({ settings: { host: "100.64.1.2", port: 1234 } }, { bridgeHost: "10.0.0.5", bridgePort: 4000 });
    const s = await getSettings();
    expect(s.host).toBe("10.0.0.5");
    expect(s.port).toBe(4000);
    expect(s.policy.bridgeHost).toBe("10.0.0.5");
  });
  it("an invalid policy host falls back to the default, not to the user setting", async () => {
    mockChrome({ settings: { host: "100.64.1.2" } }, { bridgeHost: "https://x" });
    expect((await getSettings()).host).toBe("127.0.0.1");
  });
});
