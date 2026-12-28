import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ClusteredResult, DomainCategory, RecencyWindow } from "../types.js";
import type { ResearchEngine } from "./engine.js";

export interface WatchTopic {
  id: string;
  query: string;
  domain: DomainCategory;
  recency: RecencyWindow;
  includeX?: boolean;
  addedAt: string;
  lastCheckedAt?: string;
}

export interface RadarState {
  version: 1;
  watches: WatchTopic[];
  seenKeys: Record<string, string>;
}

export interface RadarTopicReport {
  watch: WatchTopic;
  newClusters: ClusteredResult[];
  skippedSeenCount: number;
  totalFound: number;
}

export interface RadarOutput {
  checkedAt: string;
  reports: RadarTopicReport[];
  totalNew: number;
  markedSeen: boolean;
}

const MAX_SEEN_KEYS = 5000;

export function defaultStatePath(): string {
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(xdgData, "research-mcp", "state.json");
}

function slugifyId(query: string): string {
  return (
    query
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || `watch-${Date.now()}`
  );
}

export async function loadRadarState(statePath = defaultStatePath()): Promise<RadarState> {
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<RadarState>;
    return {
      version: 1,
      watches: Array.isArray(parsed.watches) ? parsed.watches : [],
      seenKeys: parsed.seenKeys && typeof parsed.seenKeys === "object" ? parsed.seenKeys : {},
    };
  } catch {
    return { version: 1, watches: [], seenKeys: {} };
  }
}

export async function saveRadarState(
  state: RadarState,
  statePath = defaultStatePath(),
): Promise<void> {
  // Bound seenKeys to keep state file small
  const entries = Object.entries(state.seenKeys);
  if (entries.length > MAX_SEEN_KEYS) {
    entries.sort((a, b) => (Date.parse(b[1]) || 0) - (Date.parse(a[1]) || 0));
    state.seenKeys = Object.fromEntries(entries.slice(0, MAX_SEEN_KEYS));
  }
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, JSON.stringify(state, null, 2), "utf8");
}

export async function addWatch(
  query: string,
  options: {
    domain?: DomainCategory;
    recency?: RecencyWindow;
    includeX?: boolean;
    statePath?: string;
  } = {},
): Promise<WatchTopic> {
  const statePath = options.statePath ?? defaultStatePath();
  const state = await loadRadarState(statePath);
  const trimmed = query.trim();
  const existing = state.watches.find(
    (w) => w.query.toLowerCase() === trimmed.toLowerCase(),
  );
  if (existing) {
    existing.domain = options.domain ?? existing.domain;
    existing.recency = options.recency ?? existing.recency;
    if (options.includeX !== undefined) existing.includeX = options.includeX;
    await saveRadarState(state, statePath);
    return existing;
  }

  let id = slugifyId(trimmed);
  if (state.watches.some((w) => w.id === id)) {
    id = `${id}-${state.watches.length + 1}`;
  }
  const watch: WatchTopic = {
    id,
    query: trimmed,
    domain: options.domain ?? "auto",
    recency: options.recency ?? "month",
    includeX: options.includeX ?? false,
    addedAt: new Date().toISOString(),
  };
  state.watches.push(watch);
  await saveRadarState(state, statePath);
  return watch;
}

export async function removeWatch(
  idOrQuery: string,
  statePath = defaultStatePath(),
): Promise<WatchTopic | undefined> {
  const state = await loadRadarState(statePath);
  const needle = idOrQuery.trim().toLowerCase();
  const idx = state.watches.findIndex(
    (w) => w.id.toLowerCase() === needle || w.query.toLowerCase() === needle,
  );
  if (idx === -1) return undefined;
  const [removed] = state.watches.splice(idx, 1);
  await saveRadarState(state, statePath);
  return removed;
}

function isClusterSeen(cluster: ClusteredResult, seenKeys: Record<string, string>): boolean {
  if (seenKeys[cluster.primary.id]) return true;
  for (const key of cluster.canonicalKeys) {
    if (seenKeys[key]) return true;
  }
  return false;
}

function markClusterSeen(
  cluster: ClusteredResult,
  seenKeys: Record<string, string>,
  timestamp: string,
): void {
  seenKeys[cluster.primary.id] = timestamp;
  for (const key of cluster.canonicalKeys) {
    seenKeys[key] = timestamp;
  }
}

export async function runRadar(
  engine: ResearchEngine,
  options: {
    topic?: string;
    limit?: number;
    markSeen?: boolean;
    statePath?: string;
  } = {},
): Promise<RadarOutput> {
  const statePath = options.statePath ?? defaultStatePath();
  const state = await loadRadarState(statePath);
  const checkedAt = new Date().toISOString();
  const limit = Math.min(Math.max(options.limit ?? 8, 1), 25);
  const markSeen = options.markSeen ?? true;

  let targets: WatchTopic[];
  if (options.topic?.trim()) {
    const needle = options.topic.trim().toLowerCase();
    const matched = state.watches.find(
      (w) => w.id.toLowerCase() === needle || w.query.toLowerCase() === needle,
    );
    targets = matched
      ? [matched]
      : [
          {
            id: slugifyId(options.topic.trim()),
            query: options.topic.trim(),
            domain: "auto",
            recency: "month",
            addedAt: checkedAt,
          },
        ];
  } else {
    targets = state.watches;
  }

  const reports: RadarTopicReport[] = [];
  let totalNew = 0;

  for (const watch of targets) {
    const searchOut = await engine.search({
      query: watch.query,
      domain: watch.domain,
      recency: watch.recency,
      includeX: watch.includeX,
      sort: "recent",
      limit: Math.min(limit * 2, 25),
    });

    const newClusters: ClusteredResult[] = [];
    let skippedSeenCount = 0;
    for (const cluster of searchOut.clusters) {
      if (isClusterSeen(cluster, state.seenKeys)) {
        skippedSeenCount += 1;
      } else {
        newClusters.push(cluster);
      }
    }

    const capped = newClusters.slice(0, limit);
    totalNew += capped.length;

    if (markSeen) {
      for (const c of capped) {
        markClusterSeen(c, state.seenKeys, checkedAt);
      }
      const persisted = state.watches.find((w) => w.id === watch.id);
      if (persisted) persisted.lastCheckedAt = checkedAt;
    }

    reports.push({
      watch,
      newClusters: capped,
      skippedSeenCount,
      totalFound: searchOut.clusters.length,
    });
  }

  if (markSeen) {
    await saveRadarState(state, statePath);
  }

  return {
    checkedAt,
    reports,
    totalNew,
    markedSeen: markSeen,
  };
}
