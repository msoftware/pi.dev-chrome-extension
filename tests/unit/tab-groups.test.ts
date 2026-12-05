import { afterEach, describe, expect, it, vi } from "vitest";

function setupChromeMock(liveGroups: Set<number>, local: Record<string, unknown> = {}) {
  let nextTabId = 100;
  let nextGroupId = 200;
  const createdTabs: Array<{ url?: string; active?: boolean }> = [];
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const k of list) if (k in local) out[k] = local[k];
          return out;
        },
        set: async (items: Record<string, unknown>) => {
          Object.assign(local, items);
        },
      },
      managed: { get: async () => ({}) },
    },
    windows: {
      getLastFocused: async () => ({ id: 1 }),
    },
    tabs: {
      get: async (id: number) => ({ id, windowId: 1, groupId: -1 }),
      create: async (opts: { url?: string; active?: boolean }) => {
        createdTabs.push(opts);
        return { id: ++nextTabId, windowId: 1, groupId: -1 };
      },
      group: async () => {
        const gid = ++nextGroupId;
        liveGroups.add(gid);
        return gid;
      },
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      get: async (id: number) => {
        if (!liveGroups.has(id)) throw new Error("No group");
        return { id };
      },
      update: async () => ({}),
    },
  };
  return { local, createdTabs };
}

afterEach(() => {
  vi.resetModules();
  delete (globalThis as any).chrome;
});

describe("tab-groups: activeGroupId persistence across worker restarts", () => {
  it("restores activeGroupId from storage without requiring a panel hello", async () => {
    const live = new Set([10]);
    const { local } = setupChromeMock(live, {
      groupSessions: [{ groupId: 10, mainTabId: 5, windowId: 1, owned: true }],
      activeGroupId: 10,
    });
    const tg = await import("../../extension/src/background/tab-groups");
    await tg.restore();
    expect(await tg.getActiveGroupId()).toBe(10);
    expect((await tg.activeSession())?.groupId).toBe(10);
    expect(local.activeGroupId).toBe(10);
  });

  it("falls back to another live session if the previous active group was closed", async () => {
    const live = new Set([20]);
    setupChromeMock(live, {
      groupSessions: [
        { groupId: 10, mainTabId: 5, windowId: 1, owned: true },
        { groupId: 20, mainTabId: 6, windowId: 1, owned: true },
      ],
      activeGroupId: 10,
    });
    const tg = await import("../../extension/src/background/tab-groups");
    await tg.restore();
    expect(await tg.getActiveGroupId()).toBe(20);
    expect((await tg.activeSession())?.mainTabId).toBe(6);
  });

  it("updates activeGroupId when the active session is removed", async () => {
    const live = new Set([10, 20]);
    setupChromeMock(live, {
      groupSessions: [
        { groupId: 10, mainTabId: 5, windowId: 1, owned: true },
        { groupId: 20, mainTabId: 6, windowId: 1, owned: true },
      ],
      activeGroupId: 20,
    });
    const tg = await import("../../extension/src/background/tab-groups");
    await tg.removeSession(20);
    expect(await tg.getActiveGroupId()).toBe(10);
    await tg.removeSession(10);
    expect(await tg.getActiveGroupId()).toBeUndefined();
  });

  it("creates a non-active background tab inside a new Agent group", async () => {
    const live = new Set<number>();
    const { createdTabs } = setupChromeMock(live);
    const tg = await import("../../extension/src/background/tab-groups");
    const session = await tg.createBackgroundSession("about:blank", "s1");
    expect(createdTabs).toEqual([{ url: "about:blank", windowId: 1, active: false }]);
    expect(session.piSessionId).toBe("s1");
    expect(await tg.getActiveGroupId()).toBe(session.groupId);
    expect((await tg.sessionForPi("s1"))?.groupId).toBe(session.groupId);
  });

  it("isolates tab groups per pi session and lets an unclaimed user group be claimed once", async () => {
    const live = new Set<number>();
    setupChromeMock(live);
    const tg = await import("../../extension/src/background/tab-groups");
    const g1 = await tg.createBackgroundSession("about:blank", "s1");
    const g2 = await tg.createBackgroundSession("about:blank", "s2");
    expect(g1.groupId).not.toBe(g2.groupId);
    expect((await tg.sessionForPi("s1"))?.groupId).toBe(g1.groupId);
    expect((await tg.sessionForPi("s2"))?.groupId).toBe(g2.groupId);
    expect(await tg.sessionForPi("s3")).toBeUndefined();

    // User clicks extension icon on a fresh tab -> unclaimed group is claimed by s3 only.
    const shared = await tg.openForTab(42);
    expect(shared.piSessionId).toBeUndefined();
    expect((await tg.sessionForPi("s3"))?.groupId).toBe(shared.groupId);
    expect(await tg.sessionForPi("s4")).toBeUndefined();
  });
});
