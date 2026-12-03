/** Tab groups = the agent's workspace (requirements section 5). */
import type { TabContextEntry } from "@pi-browser/shared";
import { getSettings } from "../common/storage";

export interface GroupSession {
  groupId: number;
  mainTabId: number;
  windowId: number;
  /** true if we created the group, false if adopted (UI-02) */
  owned: boolean;
  /** Pi session id that owns this tab group (for multi-terminal isolation). */
  piSessionId?: string;
}

let groups = new Map<number, GroupSession>(); // groupId -> session
let activeGroupId: number | undefined;
let pendingUserGroupId: number | undefined;
let loaded = false;
const snapshots = new Map<number, string>(); // groupId -> last sent tab-context snapshot (UI-08)
const dirty = new Set<number>();

async function load() {
  if (loaded) return;
  const stored = await chrome.storage.local.get(["groupSessions", "activeGroupId", "pendingUserGroupId"]);
  const r = stored.groupSessions as GroupSession[] | undefined;
  groups = new Map((r ?? []).map((g) => [g.groupId, g]));
  activeGroupId = typeof stored.activeGroupId === "number" && groups.has(stored.activeGroupId) ? stored.activeGroupId : undefined;
  pendingUserGroupId = typeof stored.pendingUserGroupId === "number" && groups.has(stored.pendingUserGroupId) ? stored.pendingUserGroupId : undefined;
  loaded = true;
}
async function persist() {
  await chrome.storage.local.set({
    groupSessions: [...groups.values()],
    activeGroupId: activeGroupId ?? null,
    pendingUserGroupId: pendingUserGroupId ?? null,
  });
}

/** UI-10: restore the session <-> group mapping after a worker restart; drop groups that no longer exist. */
export async function restore(): Promise<void> {
  await load();
  for (const g of [...groups.values()]) {
    try {
      await chrome.tabGroups.get(g.groupId);
    } catch {
      groups.delete(g.groupId);
    }
  }
  if (activeGroupId !== undefined && !groups.has(activeGroupId)) activeGroupId = undefined;
  if (pendingUserGroupId !== undefined && !groups.has(pendingUserGroupId)) pendingUserGroupId = undefined;
  if (activeGroupId === undefined && groups.size > 0) {
    activeGroupId = [...groups.values()][groups.size - 1].groupId;
  }
  await persist();
}

export async function getActiveGroupId(): Promise<number | undefined> {
  await load();
  if (activeGroupId !== undefined && groups.has(activeGroupId)) return activeGroupId;
  if (groups.size > 0) {
    activeGroupId = [...groups.values()][groups.size - 1].groupId;
    await persist();
    return activeGroupId;
  }
  return undefined;
}

export async function setActiveGroupId(groupId: number | undefined): Promise<void> {
  await load();
  activeGroupId = groupId;
  await persist();
}

async function isGroupLive(groupId: number): Promise<boolean> {
  try {
    await chrome.tabGroups.get(groupId);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the active session, validating that its Chrome tab group still exists after worker restarts. */
export async function activeSession(): Promise<GroupSession | undefined> {
  await load();
  const candidates: GroupSession[] = [];
  if (activeGroupId !== undefined) {
    const active = groups.get(activeGroupId);
    if (active) candidates.push(active);
  }
  for (const g of [...groups.values()].reverse()) {
    if (g.groupId !== activeGroupId) candidates.push(g);
  }
  let changed = false;
  for (const g of candidates) {
    if (await isGroupLive(g.groupId)) {
      if (activeGroupId !== g.groupId) {
        activeGroupId = g.groupId;
        changed = true;
      }
      if (changed) await persist();
      return g;
    }
    groups.delete(g.groupId);
    snapshots.delete(g.groupId);
    if (activeGroupId === g.groupId) activeGroupId = undefined;
    if (pendingUserGroupId === g.groupId) pendingUserGroupId = undefined;
    changed = true;
  }
  if (changed) await persist();
  return undefined;
}

/**
 * Resolve the tab group for a specific Pi session.
 * Each Pi terminal owns its own isolated tab group; an unclaimed group opened via the extension icon can be claimed once.
 */
export async function sessionForPi(piSessionId?: string): Promise<GroupSession | undefined> {
  if (!piSessionId || piSessionId === "none") return activeSession();
  await load();
  let changed = false;
  for (const g of [...groups.values()].reverse()) {
    if (g.piSessionId !== piSessionId) continue;
    if (await isGroupLive(g.groupId)) {
      return g;
    }
    groups.delete(g.groupId);
    snapshots.delete(g.groupId);
    if (activeGroupId === g.groupId) activeGroupId = undefined;
    if (pendingUserGroupId === g.groupId) pendingUserGroupId = undefined;
    changed = true;
  }
  if (pendingUserGroupId !== undefined) {
    const pending = groups.get(pendingUserGroupId);
    if (pending && !pending.piSessionId && (await isGroupLive(pending.groupId))) {
      pending.piSessionId = piSessionId;
      pendingUserGroupId = undefined;
      await persist();
      return pending;
    }
    if (pending && !(await isGroupLive(pending.groupId))) {
      groups.delete(pending.groupId);
      snapshots.delete(pending.groupId);
    }
    pendingUserGroupId = undefined;
    changed = true;
  }
  if (changed) await persist();
  return undefined;
}

export async function bindGroupToPiSession(groupId: number, piSessionId: string): Promise<void> {
  if (!piSessionId || piSessionId === "none") return;
  await load();
  const g = groups.get(groupId);
  if (!g) return;
  g.piSessionId = piSessionId;
  if (pendingUserGroupId === groupId) pendingUserGroupId = undefined;
  await persist();
}

/** Create a new background tab inside a fresh Agent tab group without disturbing active tabs. */
export async function createBackgroundSession(url = "about:blank", piSessionId?: string): Promise<GroupSession> {
  const win = await chrome.windows.getLastFocused().catch(() => null);
  const tab = await chrome.tabs.create({ url, windowId: win?.id, active: false });
  if (!tab.id) throw new Error("Could not create the tab");
  const g = await openForTab(tab.id, piSessionId);
  activeGroupId = g.groupId;
  await persist();
  return g;
}

export async function sessionForGroup(groupId: number): Promise<GroupSession | undefined> {
  await load();
  return groups.get(groupId);
}

export async function allSessions(): Promise<GroupSession[]> {
  await load();
  return [...groups.values()];
}

/** UI-02: ensure the tab belongs to a group of a session. */
export async function openForTab(tabId: number, piSessionId?: string): Promise<GroupSession> {
  await load();
  const tab = await chrome.tabs.get(tabId);
  const s = await getSettings();
  const validSid = piSessionId && piSessionId !== "none" ? piSessionId : undefined;
  if (tab.groupId !== undefined && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
    const existing = groups.get(tab.groupId);
    if (existing) {
      if (validSid && !existing.piSessionId) {
        existing.piSessionId = validSid;
        if (pendingUserGroupId === existing.groupId) pendingUserGroupId = undefined;
        await persist();
      } else if (!validSid && !existing.piSessionId) {
        pendingUserGroupId = existing.groupId;
        await persist();
      }
      return existing; // own group: nothing to do
    }
    // foreign, unmanaged group: adopt it without touching title or colour
    const g: GroupSession = { groupId: tab.groupId, mainTabId: tabId, windowId: tab.windowId, owned: false, ...(validSid ? { piSessionId: validSid } : {}) };
    groups.set(g.groupId, g);
    if (!validSid) pendingUserGroupId = g.groupId;
    await persist();
    return g;
  }
  const groupId = await chrome.tabs.group({ tabIds: [tabId] });
  await chrome.tabGroups.update(groupId, { title: s.groupTitle, color: s.groupColor });
  const g: GroupSession = { groupId, mainTabId: tabId, windowId: tab.windowId, owned: true, ...(validSid ? { piSessionId: validSid } : {}) };
  groups.set(groupId, g);
  if (!validSid) pendingUserGroupId = groupId;
  await persist();
  return g;
}

export async function groupOfTab(tabId: number): Promise<GroupSession | undefined> {
  await load();
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.groupId === undefined || tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) return undefined;
    return groups.get(tab.groupId);
  } catch {
    return undefined;
  }
}

export async function sessionForMainTab(tabId: number): Promise<GroupSession | undefined> {
  await load();
  return [...groups.values()].find((g) => g.mainTabId === tabId);
}

export async function tabsOfGroup(groupId: number): Promise<chrome.tabs.Tab[]> {
  return chrome.tabs.query({ groupId });
}

export async function tabContext(groupId: number): Promise<TabContextEntry[]> {
  const tabs = await tabsOfGroup(groupId);
  return tabs.filter((t) => t.id !== undefined).map((t) => ({ id: t.id!, title: t.title ?? "", url: t.url ?? t.pendingUrl ?? "" }));
}

/** UI-07 */
export async function assertInGroup(tabId: number, groupId: number): Promise<chrome.tabs.Tab> {
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw new Error(`Tab ${tabId} does not exist. Call tabs_context to list the tabs of this group.`);
  }
  if (tab.groupId !== groupId) {
    throw new Error(`Tab ${tabId} is not in this session's tab group. Call tabs_context to see the tabs you may use.`);
  }
  return tab;
}

export async function addTabToGroup(tabId: number, groupId: number): Promise<void> {
  await chrome.tabs.group({ tabIds: [tabId], groupId });
}

export function markDirty(groupId: number) {
  dirty.add(groupId);
}
export function isDirty(groupId: number) {
  return dirty.has(groupId);
}

/** UI-08: returns a context text when the group changed since it was last reported. */
export async function takeChangeNote(groupId: number): Promise<string | null> {
  const ctx = await tabContext(groupId);
  const snap = JSON.stringify(ctx);
  if (snapshots.get(groupId) === snap) {
    dirty.delete(groupId);
    return null;
  }
  const first = !snapshots.has(groupId);
  snapshots.set(groupId, snap);
  dirty.delete(groupId);
  if (first) return null;
  const lines = ctx.map((t) => `- tabId ${t.id}: "${t.title.slice(0, 100)}" ${t.url}`);
  return `Tab group changed. Current tabs:\n${lines.join("\n")}`;
}

export function resetSnapshot(groupId: number) {
  snapshots.delete(groupId);
}

export async function removeSession(groupId: number) {
  await load();
  groups.delete(groupId);
  snapshots.delete(groupId);
  if (pendingUserGroupId === groupId) pendingUserGroupId = undefined;
  if (activeGroupId === groupId) {
    activeGroupId = groups.size > 0 ? [...groups.values()][groups.size - 1].groupId : undefined;
  }
  await persist();
}

// One dot that blinks (filled <-> hollow). Both glyphs have the same width, so the tab group never changes size.
const frames = ["●", "○"];
const animations = new Map<number, ReturnType<typeof setInterval>>();

/** UI-09: a blinking dot in the group title while working, a tick after run_state settled. */
export async function setGroupStatus(groupId: number, state: "working" | "done" | "idle"): Promise<void> {
  const s = await getSettings();
  const stop = () => {
    const t = animations.get(groupId);
    if (t) clearInterval(t);
    animations.delete(groupId);
  };
  try {
    if (state === "working") {
      stop();
      let i = 0;
      const tick = () => void chrome.tabGroups.update(groupId, { title: `${s.groupTitle} ${frames[i++ % frames.length]}` }).catch(stop);
      tick();
      animations.set(groupId, setInterval(tick, 600));
    } else {
      stop();
      await chrome.tabGroups.update(groupId, { title: state === "done" ? `${s.groupTitle} ✓` : s.groupTitle });
    }
  } catch {
    stop();
  }
}

// ---- Which tabs the agent is acting in (UI-07 / SEC-07) ----------------------------------------------------------------
// A new tab joins the agent's group only if its opener is a tab the agent is acting in right now (or just was): a link
// with target=_blank, window.open from javascript_tool, a form submit. Tabs the user opens themselves stay outside.

/** How long after a tool call a tab it opens still counts as opened by the agent (pages may open popups a bit later). */
export const AGENT_OPENED_TAB_GRACE_MS = 3000;
const actingCount = new Map<number, number>();
const actedAt = new Map<number, number>();

export function beginAgentAction(tabId: number) {
  actingCount.set(tabId, (actingCount.get(tabId) ?? 0) + 1);
}

export function endAgentAction(tabId: number) {
  const n = (actingCount.get(tabId) ?? 1) - 1;
  if (n > 0) actingCount.set(tabId, n);
  else actingCount.delete(tabId);
  actedAt.set(tabId, Date.now());
}

export function agentActingIn(tabId: number, now = Date.now()): boolean {
  if ((actingCount.get(tabId) ?? 0) > 0) return true;
  const at = actedAt.get(tabId);
  return at !== undefined && now - at <= AGENT_OPENED_TAB_GRACE_MS;
}

export function forgetAgentActions(tabId: number) {
  actingCount.delete(tabId);
  actedAt.delete(tabId);
}
