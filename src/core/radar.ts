import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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
  warnings: string[];
  allSourcesFailed: boolean;
}

export interface RadarOutput {
  checkedAt: string;
  reports: RadarTopicReport[];
  totalNew: number;
  markedSeen: boolean;
}

const MAX_SEEN_KEYS = 5000;
const VALID_DOMAINS = new Set<DomainCategory>(["auto", "ai", "science", "math", "software", "general"]);
const VALID_RECENCY = new Set<RecencyWindow>(["day", "week", "month", "year", "any"]);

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
  let raw: string;
  try {
    raw = await readFile(statePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { version: 1, watches: [], seenKeys: {} };
    }
    throw new Error(`Could not read radar state file ${statePath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  let parsed: Partial<RadarState>;
  try {
    parsed = JSON.parse(raw) as Partial<RadarState>;
  } catch (err) {
    throw new Error(
      `Radar state file ${statePath} contains invalid JSON (${err instanceof Error ? err.message : String(err)}). Repair or remove it before continuing.`,
    );
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error(`Radar state file ${statePath} has an unexpected format.`);
  }

  return {
    version: 1,
    watches: Array.isArray(parsed.watches) ? parsed.watches : [],
    seenKeys: parsed.seenKeys && typeof parsed.seenKeys === "object" ? parsed.seenKeys : {},
  };
}

export async function saveRadarState(
  state: RadarState,
  statePath = defaultStatePath(),
): Promise<void> {
  const entries = Object.entries(state.seenKeys);
  if (entries.length > MAX_SEEN_KEYS) {
    entries.sort((a, b) => (Date.parse(b[1]) || 0) - (Date.parse(a[1]) || 0));
    state.seenKeys = Object.fromEntries(entries.slice(0, MAX_SEEN_KEYS));
  }
  await mkdir(dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await writeFile(tmpPath, JSON.stringify(state, null, 2), "utf8");
  await rename(tmpPath, statePath);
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
  const domain = options.domain ?? "auto";
  const recency = options.recency ?? "month";
  if (!VALID_DOMAINS.has(domain)) {
    throw new Error(`Invalid domain "${domain}". Must be one of: ${[...VALID_DOMAINS].join(", ")}.`);
  }
  if (!VALID_RECENCY.has(recency)) {
    throw new Error(`Invalid recency "${recency}". Must be one of: ${[...VALID_RECENCY].join(", ")}.`);
  }

  const statePath = options.statePath ?? defaultStatePath();
  const state = await loadRadarState(statePath);
  const trimmed = query.trim();
  const existing = state.watches.find((w) => w.query.toLowerCase() === trimmed.toLowerCase());
  if (existing) {
    existing.domain = domain;
    existing.recency = recency;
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
    domain,
    recency,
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

function collectSeenKeysForCluster(cluster: ClusteredResult): string[] {
  // Record primary artifact ID and cluster canonical identity keys
  return [...new Set([cluster.primary.id, ...cluster.canonicalKeys])];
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
  const initialState = await loadRadarState(statePath);
  const checkedAt = new Date().toISOString();
  const limit = Math.min(Math.max(options.limit ?? 8, 1), 25);
  const markSeen = options.markSeen ?? true;

  let targets: WatchTopic[];
  if (options.topic?.trim()) {
    const needle = options.topic.trim().toLowerCase();
    const matched = initialState.watches.find(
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
    targets = initialState.watches;
  }

  const reports: RadarTopicReport[] = [];
  let totalNew = 0;
  const newlySeenKeys = new Set<string>();
  const succeededWatchIds = new Set<string>();

  for (const watch of targets) {
    const searchOut = await engine.search({
      query: watch.query,
      domain: VALID_DOMAINS.has(watch.domain) ? watch.domain : "auto",
      recency: VALID_RECENCY.has(watch.recency) ? watch.recency : "month",
      includeX: watch.includeX,
      sort: "recent",
      limit: Math.min(limit * 2, 25),
    });

    const warnings = searchOut.sourceStats
      .filter((s) => s.warning)
      .map((s) => `${s.source}: ${s.warning}`);
    const allSourcesFailed =
      searchOut.sourceStats.length > 0 &&
      searchOut.totalArtifacts === 0 &&
      searchOut.sourceStats.every((s) => Boolean(s.warning));

    const newClusters: ClusteredResult[] = [];
    let skippedSeenCount = 0;
    for (const cluster of searchOut.clusters) {
      if (isClusterSeen(cluster, initialState.seenKeys)) {
        skippedSeenCount += 1;
      } else {
        newClusters.push(cluster);
      }
    }

    const capped = newClusters.slice(0, limit);
    totalNew += capped.length;

    if (!allSourcesFailed) {
      succeededWatchIds.add(watch.id);
      if (markSeen) {
        for (const c of capped) {
          for (const k of collectSeenKeysForCluster(c)) {
            newlySeenKeys.add(k);
          }
        }
      }
    }

    reports.push({
      watch,
      newClusters: capped,
      skippedSeenCount,
      totalFound: searchOut.clusters.length,
      warnings,
      allSourcesFailed,
    });
  }

  // Merge updates onto freshly loaded disk state so concurrent watch additions/removals are preserved
  if (markSeen && (newlySeenKeys.size > 0 || succeededWatchIds.size > 0)) {
    const latestState = await loadRadarState(statePath);
    for (const k of newlySeenKeys) {
      latestState.seenKeys[k] = checkedAt;
    }
    for (const w of latestState.watches) {
      if (succeededWatchIds.has(w.id)) {
        w.lastCheckedAt = checkedAt;
      }
    }
    await saveRadarState(latestState, statePath);
  }

  return {
    checkedAt,
    reports,
    totalNew,
    markedSeen: markSeen,
  };
}
