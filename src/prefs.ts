import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import type { EngineId, EngineOverrides } from "./model.js";

export type TriggerMode = "mentions" | "all";

export type ThreadPreferences = {
  defaultEngine?: EngineId;
  triggerMode?: TriggerMode;
  engines?: Partial<Record<EngineId, EngineOverrides>>;
};

export type ChannelPreferences = {
  defaultEngine?: EngineId;
  triggerMode?: TriggerMode;
  engines?: Partial<Record<EngineId, EngineOverrides>>;
  threads?: Record<string, ThreadPreferences>;
};

type PreferencesRoot = {
  version: 1;
  channels: Record<string, ChannelPreferences>;
};

const ENGINE_IDS: EngineId[] = ["pi", "codex"];
const DEFAULT_PREFS: PreferencesRoot = { version: 1, channels: {} };

function prefsPath(workingDir: string): string {
  return join(workingDir, "prefs.json");
}

function readPrefs(workingDir: string): PreferencesRoot {
  const path = prefsPath(workingDir);
  if (!existsSync(path)) {
    return { ...DEFAULT_PREFS, channels: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as PreferencesRoot;
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_PREFS, channels: {} };
    const channels = parsed.channels && typeof parsed.channels === "object" ? parsed.channels : {};
    return { version: 1, channels };
  } catch {
    return { ...DEFAULT_PREFS, channels: {} };
  }
}

function writePrefs(workingDir: string, prefs: PreferencesRoot): void {
  const path = prefsPath(workingDir);
  const payload = JSON.stringify(prefs, null, 2);
  writeFileSync(path, payload, "utf-8");
}

function cleanEngineOverrides(overrides?: EngineOverrides): EngineOverrides | undefined {
  if (!overrides) return undefined;
  const cleaned: EngineOverrides = {};
  if (typeof overrides.model === "string" && overrides.model.trim()) {
    cleaned.model = overrides.model.trim();
  }
  if (typeof overrides.reasoning === "string" && overrides.reasoning.trim()) {
    cleaned.reasoning = overrides.reasoning.trim();
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function cleanEngineMap(
  engines?: Partial<Record<EngineId, EngineOverrides>>,
): Partial<Record<EngineId, EngineOverrides>> | undefined {
  if (!engines) return undefined;
  const cleaned: Partial<Record<EngineId, EngineOverrides>> = {};
  for (const engine of ENGINE_IDS) {
    const override = cleanEngineOverrides(engines[engine]);
    if (override) cleaned[engine] = override;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function cleanThreadPrefs(prefs: ThreadPreferences): ThreadPreferences | undefined {
  const cleaned: ThreadPreferences = {};
  if (prefs.defaultEngine) cleaned.defaultEngine = prefs.defaultEngine;
  if (prefs.triggerMode) cleaned.triggerMode = prefs.triggerMode;
  const engines = cleanEngineMap(prefs.engines);
  if (engines) cleaned.engines = engines;
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function cleanChannelPrefs(prefs: ChannelPreferences): ChannelPreferences | undefined {
  const cleaned: ChannelPreferences = {};
  if (prefs.defaultEngine) cleaned.defaultEngine = prefs.defaultEngine;
  if (prefs.triggerMode) cleaned.triggerMode = prefs.triggerMode;
  const engines = cleanEngineMap(prefs.engines);
  if (engines) cleaned.engines = engines;
  if (prefs.threads) {
    const threads: Record<string, ThreadPreferences> = {};
    for (const [threadId, threadPrefs] of Object.entries(prefs.threads)) {
      const cleanedThread = cleanThreadPrefs(threadPrefs);
      if (cleanedThread) threads[threadId] = cleanedThread;
    }
    if (Object.keys(threads).length > 0) cleaned.threads = threads;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function loadChannelPrefs(workingDir: string, channelId: string): ChannelPreferences {
  const prefs = readPrefs(workingDir);
  return prefs.channels[channelId] ? { ...prefs.channels[channelId] } : {};
}

export function updateChannelPrefs(
  workingDir: string,
  channelId: string,
  updater: (prefs: ChannelPreferences) => ChannelPreferences,
): ChannelPreferences {
  const prefs = readPrefs(workingDir);
  const current = prefs.channels[channelId] ? { ...prefs.channels[channelId] } : {};
  const updated = updater(current);
  const cleaned = cleanChannelPrefs(updated);
  if (cleaned) {
    prefs.channels[channelId] = cleaned;
  } else {
    delete prefs.channels[channelId];
  }
  writePrefs(workingDir, prefs);
  return cleaned || {};
}

export function updateThreadPrefs(
  workingDir: string,
  channelId: string,
  threadId: string,
  updater: (prefs: ThreadPreferences) => ThreadPreferences,
): ChannelPreferences {
  return updateChannelPrefs(workingDir, channelId, (channelPrefs) => {
    const threads = { ...(channelPrefs.threads || {}) };
    const current = threads[threadId] ? { ...threads[threadId] } : {};
    const updated = updater(current);
    const cleanedThread = cleanThreadPrefs(updated);
    if (cleanedThread) {
      threads[threadId] = cleanedThread;
    } else {
      delete threads[threadId];
    }
    const next: ChannelPreferences = { ...channelPrefs };
    if (Object.keys(threads).length > 0) {
      next.threads = threads;
    } else {
      delete next.threads;
    }
    return next;
  });
}

export function resolveDefaultEngine(
  prefs: ChannelPreferences,
  threadId: string | null | undefined,
  fallback: EngineId,
): EngineId {
  const threadDefault = threadId ? prefs.threads?.[threadId]?.defaultEngine : undefined;
  return threadDefault ?? prefs.defaultEngine ?? fallback;
}

export function resolveTriggerMode(
  prefs: ChannelPreferences,
  threadId: string | null | undefined,
  fallback: TriggerMode,
): TriggerMode {
  const threadMode = threadId ? prefs.threads?.[threadId]?.triggerMode : undefined;
  return threadMode ?? prefs.triggerMode ?? fallback;
}

export function resolveEngineOverrides(
  prefs: ChannelPreferences,
  engine: EngineId,
  threadId: string | null | undefined,
): EngineOverrides {
  const combined: EngineOverrides = {};
  const channelOverrides = prefs.engines?.[engine];
  if (channelOverrides?.model) combined.model = channelOverrides.model;
  if (channelOverrides?.reasoning) combined.reasoning = channelOverrides.reasoning;
  const threadOverrides = threadId ? prefs.threads?.[threadId]?.engines?.[engine] : undefined;
  if (threadOverrides?.model) combined.model = threadOverrides.model;
  if (threadOverrides?.reasoning) combined.reasoning = threadOverrides.reasoning;
  return combined;
}

export function resolveOverrideValue(
  prefs: ChannelPreferences,
  engine: EngineId,
  key: keyof EngineOverrides,
  threadId: string | null | undefined,
): string | undefined {
  const overrides = resolveEngineOverrides(prefs, engine, threadId);
  const value = overrides[key];
  if (typeof value === "string" && value.trim()) return value;
  return undefined;
}
