import type {
  AdapterStatus,
  ArtifactMetrics,
  ClusteredResult,
  InspectionResult,
  ResearchArtifact,
} from "./types.js";
import type {
  RelatedOutput,
  ResearchBriefOutput,
  ResearchPulseOutput,
  ResearchSearchOutput,
  TrendingOutput,
} from "./core/engine.js";
import type {
  BookmarkMatch,
  SaveBookmarkResult,
  SavedBookmark,
  SearchBookmarksResult,
  SyncBookmarksResult,
} from "./core/bookmarks.js";
import type { RadarOutput, WatchTopic } from "./core/radar.js";

function formatMetrics(metrics: ArtifactMetrics): string {
  const parts: string[] = [];
  if (metrics.stars !== undefined) parts.push(`★ ${metrics.stars.toLocaleString()}`);
  if (metrics.citations !== undefined) parts.push(`${metrics.citations.toLocaleString()} citations`);
  if (metrics.upvotes !== undefined) parts.push(`↑ ${metrics.upvotes} upvotes`);
  if (metrics.points !== undefined) parts.push(`${metrics.points} pts`);
  if (metrics.comments !== undefined && metrics.comments > 0) parts.push(`${metrics.comments} comments`);
  if (metrics.likes !== undefined && metrics.likes > 0) parts.push(`${metrics.likes} likes`);
  if (metrics.reposts !== undefined && metrics.reposts > 0) parts.push(`${metrics.reposts} reposts`);
  if (metrics.downloads !== undefined && metrics.downloads > 0) {
    parts.push(`${metrics.downloads.toLocaleString()} downloads`);
  }
  return parts.join(" · ");
}

function mergeMetrics(cluster: ClusteredResult): ArtifactMetrics {
  const merged: ArtifactMetrics = { ...cluster.primary.metrics };
  for (const c of cluster.corroborations) {
    for (const [k, v] of Object.entries(c.metrics) as Array<[keyof ArtifactMetrics, number | undefined]>) {
      if (v === undefined) continue;
      merged[k] = merged[k] !== undefined ? Math.max(merged[k]!, v) : v;
    }
  }
  return merged;
}

function formatDate(iso?: string): string | undefined {
  if (!iso) return undefined;
  return iso.slice(0, 10);
}

function formatCluster(cluster: ClusteredResult, index: number): string {
  const p = cluster.primary;
  const metrics = formatMetrics(mergeMetrics(cluster));
  const dateStr = formatDate(p.updatedAt || p.publishedAt);
  const headerBits = [
    `[${p.kind}]`,
    cluster.sources.length > 1 ? `sources: ${cluster.sources.join(" + ")}` : p.source,
    dateStr,
    metrics || null,
  ].filter(Boolean);

  const lines: string[] = [];
  lines.push(`### ${index + 1}. ${p.title}`);
  lines.push(`- **ID**: \`${p.id}\` | **URL**: ${p.url}`);
  lines.push(`- **Meta**: ${headerBits.join(" | ")}`);
  if (p.authors.length > 0) {
    lines.push(`- **Authors**: ${p.authors.slice(0, 5).join(", ")}${p.authors.length > 5 ? " et al." : ""}`);
  }
  if (p.summary) {
    lines.push(`- **Summary**: ${p.summary}`);
  }
  if (p.tags.length > 0) {
    lines.push(`- **Tags**: ${p.tags.slice(0, 7).join(", ")}`);
  }

  // Show high-value cross-links (GitHub, arXiv, HF, discussions) beyond primary URL
  const interestingLinks = cluster.allLinks
    .filter((l) => l.url !== p.url && l.type !== "other")
    .slice(0, 6);
  if (interestingLinks.length > 0) {
    const linkText = interestingLinks
      .map((l) => `${l.label || l.type}: ${l.url}`)
      .join(" | ");
    lines.push(`- **Linked artifacts**: ${linkText}`);
  }

  if (cluster.corroborations.length > 0) {
    const corrobText = cluster.corroborations
      .slice(0, 4)
      .map((c) => {
        const cm = formatMetrics(c.metrics);
        return `${c.source} (\`${c.id}\`${cm ? `, ${cm}` : ""})`;
      })
      .join("; ");
    lines.push(`- **Also seen on**: ${corrobText}`);
  }

  return lines.join("\n");
}

export function formatSearchOutput(output: ResearchSearchOutput): string {
  const lines: string[] = [];
  lines.push(`# Research Results: "${output.query}"`);
  lines.push(
    `Domain: **${output.resolvedDomain}** | Returned **${output.clusters.length}** clustered results (from ${output.totalArtifacts} raw artifacts across ${output.sourcesQueried.join(", ")})`,
  );

  const statsLine = output.sourceStats
    .map((s) => `${s.source}: ${s.count}${s.backend ? ` [${s.backend}]` : ""} (${s.durationMs}ms)`)
    .join(" · ");
  lines.push(`Sources: ${statsLine}`);

  const warnings = output.sourceStats
    .filter((s) => s.warning)
    .map((s) => `- ${s.source}: ${s.warning}`);
  if (warnings.length > 0) {
    lines.push("\n**Source warnings:**");
    lines.push(...warnings);
  }

  if (output.skippedUnconfigured.length > 0) {
    lines.push(
      `\n_Optional unconfigured sources skipped: ${output.skippedUnconfigured.join(", ")} (call \`list_sources\` for setup hints)._`,
    );
  }

  if (output.savedBookmarks && output.savedBookmarks.length > 0) {
    lines.push(...formatSavedBookmarksInlineSection(output.savedBookmarks));
  }

  if (output.clusters.length === 0) {
    lines.push("\nNo matching artifacts found. Try broadening the query or recency window.");
    return lines.join("\n");
  }

  lines.push("");
  for (const [i, cluster] of output.clusters.entries()) {
    lines.push(formatCluster(cluster, i));
    lines.push("");
  }

  lines.push(
    "_Tip: Call `inspect_artifact` with any ID or URL above to read the full README, paper abstract/links, model card, or HN thread; call `find_related` to traverse citations, linked code, and discussions._",
  );
  return lines.join("\n");
}

export function formatTrendingOutput(output: TrendingOutput): string {
  const lines: string[] = [];
  lines.push(
    output.topic
      ? `# Trending Research & Open-Source Activity: "${output.topic}"`
      : "# Trending Research & Open-Source Activity",
  );
  lines.push(`Showing **${output.clusters.length}** cross-linked items across HF Daily Papers, GitHub, and Hacker News.`);

  if (output.warnings.length > 0) {
    lines.push("\n**Warnings:**");
    for (const w of output.warnings) lines.push(`- ${w}`);
  }

  if (output.clusters.length === 0) {
    lines.push("\nNo trending matches found for this filter. Try `research_search` with a broader timeframe.");
    return lines.join("\n");
  }

  lines.push("");
  for (const [i, cluster] of output.clusters.entries()) {
    lines.push(formatCluster(cluster, i));
    lines.push("");
  }
  return lines.join("\n");
}

export function formatInspectionOutput(res: InspectionResult): string {
  const lines: string[] = [];
  lines.push(`# ${res.title}`);
  lines.push(`- **Target**: \`${res.target}\` | **Kind**: ${res.kind} | **Source**: ${res.source}`);
  lines.push(`- **URL**: ${res.url}`);
  if (res.authors && res.authors.length > 0) {
    lines.push(`- **Authors**: ${res.authors.join(", ")}`);
  }
  const dates = [
    res.publishedAt ? `published ${formatDate(res.publishedAt)}` : null,
    res.updatedAt ? `updated ${formatDate(res.updatedAt)}` : null,
  ].filter(Boolean);
  if (dates.length > 0) lines.push(`- **Dates**: ${dates.join(" · ")}`);

  const metrics = res.metrics ? formatMetrics(res.metrics) : "";
  if (metrics) lines.push(`- **Metrics**: ${metrics}`);

  if (typeof res.meta?.license === "string" && res.meta.license.trim()) {
    lines.push(`- **License**: ${res.meta.license.trim()}`);
  }
  if (typeof res.meta?.installCommand === "string" && res.meta.installCommand.trim()) {
    lines.push(`- **Install**: \`${res.meta.installCommand.trim()}\``);
  }

  if (res.tags && res.tags.length > 0) {
    lines.push(`- **Tags**: ${res.tags.join(", ")}`);
  }

  if (res.links.length > 0) {
    lines.push("- **Discovered links**:");
    for (const l of res.links.slice(0, 12)) {
      lines.push(`  - [${l.label || l.type}] ${l.url}`);
    }
  }

  for (const sec of res.sections) {
    lines.push(`\n## ${sec.heading}\n`);
    lines.push(sec.content);
  }

  return lines.join("\n");
}

function formatCompactArtifactList(items: ResearchArtifact[]): string[] {
  return items.map((a, i) => {
    const m = formatMetrics(a.metrics);
    const date = formatDate(a.publishedAt || a.updatedAt);
    const meta = [a.source, date, m || null].filter(Boolean).join(" · ");
    return `${i + 1}. **${a.title}** (\`${a.id}\`) — ${meta}\n   ${a.url}${a.summary ? `\n   ${a.summary.slice(0, 220)}` : ""}`;
  });
}

export function formatRelatedOutput(res: RelatedOutput): string {
  const lines: string[] = [];
  lines.push(`# Related Research Graph: ${res.resolvedTitle}`);
  lines.push(`Target: \`${res.target}\` (${res.resolvedUrl})`);

  if (res.warnings.length > 0) {
    lines.push("\n**Notes:**");
    for (const w of res.warnings) lines.push(`- ${w}`);
  }

  if (res.linkedArtifacts.length > 0) {
    lines.push("\n## Direct Linked Artifacts");
    for (const l of res.linkedArtifacts.slice(0, 10)) {
      lines.push(`- [${l.label || l.type}] ${l.url}`);
    }
  }

  if (res.citingPapers.length > 0) {
    lines.push(`\n## Citing Papers (${res.citingPapers.length})`);
    lines.push(...formatCompactArtifactList(res.citingPapers));
  }

  if (res.referencedPapers.length > 0) {
    lines.push(`\n## Key Referenced Papers (${res.referencedPapers.length})`);
    lines.push(...formatCompactArtifactList(res.referencedPapers));
  }

  if (res.discussions.length > 0) {
    lines.push(`\n## Community Discussions (${res.discussions.length})`);
    lines.push(...formatCompactArtifactList(res.discussions));
  }

  if (res.similarRepos.length > 0) {
    lines.push(`\n## Related GitHub Repositories (${res.similarRepos.length})`);
    lines.push(...formatCompactArtifactList(res.similarRepos));
  }

  if (
    res.citingPapers.length === 0 &&
    res.referencedPapers.length === 0 &&
    res.discussions.length === 0 &&
    res.similarRepos.length === 0
  ) {
    lines.push("\nNo additional graph neighbors found yet.");
  }

  return lines.join("\n");
}

function formatPublishedAndUpdated(publishedAt?: string, updatedAt?: string): string {
  const pub = formatDate(publishedAt);
  const upd = formatDate(updatedAt);
  if (pub && upd && pub !== upd) {
    const pubMs = Date.parse(publishedAt!);
    const updMs = Date.parse(updatedAt!);
    if (!Number.isNaN(pubMs) && !Number.isNaN(updMs) && Math.abs(updMs - pubMs) > 7 * 86_400_000) {
      return `pub ${pub} (rev ${upd})`;
    }
  }
  return pub || upd || "";
}

export function formatPulseOutput(pulse: ResearchPulseOutput): string {
  const lines: string[] = [
    `# Fast Pulse: "${pulse.query}"`,
    `Domain: **${pulse.resolvedDomain}** | **${pulse.clusters.length}** quick hits in **${pulse.durationMs}ms** (${pulse.sourcesQueried.join(", ")})`,
  ];

  if (pulse.warnings.length > 0) {
    lines.push(`_Notes: ${pulse.warnings.slice(0, 3).join("; ")}_`);
  }

  if (pulse.clusters.length === 0) {
    lines.push("\nNo fast matches found. Try `research brief` for a wider multi-source landscape sweep.");
    return lines.join("\n");
  }

  lines.push("");
  for (const [i, c] of pulse.clusters.entries()) {
    const m = formatMetrics(mergeMetrics(c));
    const date = formatPublishedAndUpdated(c.primary.publishedAt, c.primary.updatedAt);
    const meta = [c.primary.kind, c.sources.join("+"), date, m || null]
      .filter(Boolean)
      .join(" · ");
    const snippetLimit = i === 0 ? 1500 : i < 3 ? 650 : 240;
    const summary = c.primary.summary.replace(/\s+/g, " ").trim().slice(0, snippetLimit);
    lines.push(
      `${i + 1}. **${c.primary.title}** (\`${c.primary.id}\`) — ${meta}\n   ${c.primary.url}\n   ${summary}`,
    );
  }
  lines.push(
    "\n_Fast check complete. Use `research inspect <id>` for exact details or `research brief` for a full categorized landscape._",
  );
  return lines.join("\n");
}

function landscapeCategory(c: ClusteredResult): string {
  if (c.primary.source === "blogs") return "Engineering Blogs & Writeups";
  switch (c.primary.kind) {
    case "paper":
      return "Papers & Preprints";
    case "repo":
    case "package":
      return "Open-Source Code & Packages";
    case "model":
    case "dataset":
    case "space":
      return "Models & Datasets";
    case "video":
    case "discussion":
    case "post":
      return "Talks, Videos & Community Discussions";
    default:
      return "Engineering Blogs & Writeups";
  }
}

const LANDSCAPE_BUCKET_ORDER = [
  "Papers & Preprints",
  "Open-Source Code & Packages",
  "Models & Datasets",
  "Engineering Blogs & Writeups",
  "Talks, Videos & Community Discussions",
];

export function formatBriefOutput(brief: ResearchBriefOutput): string {
  const budget = brief.maxChars || 14_000;
  const allClusters = [...brief.deepDives.map((d) => d.cluster), ...brief.additionalResults];
  const headerLines: string[] = [
    `# Research Landscape & Brief: "${brief.query}"`,
    `Domain: **${brief.resolvedDomain}** | Scanned **${brief.totalArtifacts}** artifacts across ${brief.sourcesQueried.join(", ")} | Mapped **${allClusters.length}** items · Deep-inspected **${brief.deepDives.length}**`,
  ];

  if (brief.warnings.length > 0) {
    headerLines.push("\n**Source notes:**");
    for (const w of brief.warnings.slice(0, 4)) headerLines.push(`- ${w}`);
  }

  if (brief.savedBookmarks && brief.savedBookmarks.length > 0) {
    headerLines.push(...formatSavedBookmarksInlineSection(brief.savedBookmarks));
  }

  // Build categorized bird's-eye Landscape Map covering all returned items (beyond just the top 3!)
  const headerText = headerLines.join("\n");
  const landscapeBudget = Math.floor(budget * 0.44);
  let landscapeText = "";

  if (allClusters.length > 0 && landscapeBudget > 250) {
    const grouped = new Map<string, ClusteredResult[]>();
    for (const c of allClusters) {
      const cat = landscapeCategory(c);
      const list = grouped.get(cat) ?? [];
      list.push(c);
      grouped.set(cat, list);
    }
    const deepDiveIds = new Set(brief.deepDives.map((d) => d.cluster.primary.id));
    const formatEntry = (c: ClusteredResult): string => {
      const m = formatMetrics(mergeMetrics(c));
      const date = formatPublishedAndUpdated(c.primary.publishedAt, c.primary.updatedAt);
      const star = deepDiveIds.has(c.primary.id) ? " *(deep-dived below)*" : "";
      const meta = [c.sources.join("+"), date, m || null].filter(Boolean).join(" · ");
      const blurb = c.primary.summary.replace(/\s+/g, " ").trim().slice(0, 130);
      return `- **${c.primary.title}** (\`${c.primary.id}\`, ${meta})${star} — ${c.primary.url}${blurb ? `\n  ${blurb}` : ""}`;
    };

    // Round-robin allocate entries across populated categories so every category gets visible slots
    const populatedCats = LANDSCAPE_BUCKET_ORDER.filter((cat) => (grouped.get(cat)?.length ?? 0) > 0);
    const chosenByCat = new Map<string, string[]>(populatedCats.map((cat) => [cat, []]));
    let used = "\n## Landscape Map (Broader Field Overview)".length;
    for (const cat of populatedCats) {
      used += `\n### ${cat} (${grouped.get(cat)!.length})`.length + 1;
    }

    let shownCount = 0;
    let round = 0;
    while (true) {
      let addedThisRound = false;
      for (const cat of populatedCats) {
        const items = grouped.get(cat)!;
        if (round >= items.length) continue;
        const entry = formatEntry(items[round]!);
        if (used + entry.length + 60 > landscapeBudget) continue;
        chosenByCat.get(cat)!.push(entry);
        used += entry.length + 1;
        shownCount += 1;
        addedThisRound = true;
      }
      if (!addedThisRound) break;
      round += 1;
    }

    const lines: string[] = ["\n## Landscape Map (Broader Field Overview)"];
    for (const cat of populatedCats) {
      const entries = chosenByCat.get(cat)!;
      if (entries.length === 0) continue;
      lines.push(`\n### ${cat} (${grouped.get(cat)!.length})`);
      lines.push(...entries);
    }
    const omitted = allClusters.length - shownCount;
    if (omitted > 0) {
      lines.push(`\n_(+${omitted} additional item(s) omitted to fit the ${budget.toLocaleString()}-char budget)_`);
    }
    landscapeText = lines.join("\n");
  }

  const deepDiveTotalBudget = Math.max(400, budget - headerText.length - landscapeText.length - 40);
  const perDiveBudget = Math.max(
    250,
    Math.floor(deepDiveTotalBudget / Math.max(brief.deepDives.length, 1)),
  );

  const deepDiveBlocks: string[] = ["\n## Deep Dives\n"];
  for (const [idx, dive] of brief.deepDives.entries()) {
    const c = dive.cluster;
    const m = formatMetrics(mergeMetrics(c));
    const diveLines: string[] = [
      `### ${idx + 1}. ${c.primary.title}`,
      `- **ID**: \`${c.primary.id}\` | **URL**: ${c.primary.url} | **Sources**: ${c.sources.join(" + ")}${m ? ` | ${m}` : ""}`,
    ];
    if (typeof dive.inspection?.meta?.license === "string" && dive.inspection.meta.license.trim()) {
      diveLines.push(`- **License**: ${dive.inspection.meta.license.trim()}`);
    }

    const keyLinks = c.allLinks
      .filter((l) => l.url !== c.primary.url && l.type !== "other")
      .slice(0, 4);
    if (keyLinks.length > 0) {
      diveLines.push(
        `- **Linked**: ${keyLinks.map((l) => `${l.label || l.type}: ${l.url}`).join(" | ")}`,
      );
    }

    let usedChars = diveLines.join("\n").length;
    if (dive.inspection) {
      for (const sec of dive.inspection.sections.slice(0, 3)) {
        const remainingForDive = perDiveBudget - usedChars - sec.heading.length - 12;
        if (remainingForDive < 80) break;
        const snippet =
          sec.content.length > remainingForDive
            ? `${sec.content.slice(0, remainingForDive - 1).trimEnd()}…`
            : sec.content;
        const secText = `\n#### ${sec.heading}\n${snippet}`;
        diveLines.push(secText);
        usedChars += secText.length;
      }
    } else {
      const remainingForDive = Math.max(100, perDiveBudget - usedChars - 20);
      const sumText =
        c.primary.summary.length > remainingForDive
          ? `${c.primary.summary.slice(0, remainingForDive - 1).trimEnd()}…`
          : c.primary.summary;
      diveLines.push(`- **Summary**: ${sumText}`);
      if (dive.inspectError) diveLines.push(`- _(Deep inspect note: ${dive.inspectError})_`);
    }

    deepDiveBlocks.push(`${diveLines.join("\n")}\n`);
  }

  let output = landscapeText
    ? `${headerText}\n${landscapeText}\n${deepDiveBlocks.join("\n")}`
    : `${headerText}\n${deepDiveBlocks.join("\n")}`;

  if (output.length > budget) {
    output = `${output.slice(0, Math.max(0, budget - 1)).trimEnd()}…`;
  }

  return output;
}

export function formatRadarOutput(radar: RadarOutput): string {
  const lines: string[] = [];
  lines.push(`# Research Radar (${radar.checkedAt.slice(0, 10)})`);
  if (radar.reports.length === 0) {
    lines.push(
      "\nNo saved watch topics yet. Add one with `research watch add \"agent orchestration\"` or pass a topic directly (`research radar \"agent orchestration\"`).",
    );
    return lines.join("\n");
  }
  lines.push(
    `Found **${radar.totalNew}** new unseen item(s) across **${radar.reports.length}** topic(s)${radar.markedSeen ? " (marked as seen)" : " (peek mode — not marked seen)"}.`,
  );

  for (const report of radar.reports) {
    lines.push(
      `\n## Watch: "${report.watch.query}" (\`${report.watch.id}\`, domain: ${report.watch.domain}, window: ${report.watch.recency})`,
    );
    if (report.allSourcesFailed) {
      lines.push("**Check failed — all sources returned errors (lastCheckedAt not advanced):**");
      for (const w of report.warnings) lines.push(`- ${w}`);
      continue;
    }
    lines.push(
      `New: **${report.newClusters.length}** | Already seen: ${report.skippedSeenCount}`,
    );
    if (report.warnings.length > 0) {
      lines.push(`_Partial source warnings: ${report.warnings.join("; ")}_`);
    }
    if (report.newClusters.length === 0) {
      lines.push("_Nothing new since last check._");
      continue;
    }
    lines.push("");
    for (const [i, c] of report.newClusters.entries()) {
      lines.push(formatCluster(c, i));
      lines.push("");
    }
  }
  return lines.join("\n");
}

export function formatWatchList(watches: WatchTopic[]): string {
  if (watches.length === 0) {
    return 'No watched topics yet. Add one with: `research watch add "<query>"`';
  }
  const lines = ["# Watched Research Topics\n"];
  for (const w of watches) {
    lines.push(
      `- **${w.query}** (\`${w.id}\`) — domain: ${w.domain}, recency: ${w.recency}${w.includeX ? ", +X" : ""}${w.lastCheckedAt ? `, last checked: ${w.lastCheckedAt.slice(0, 10)}` : ", never checked"}`,
    );
  }
  return lines.join("\n");
}

export function formatSourcesOutput(statuses: AdapterStatus[]): string {
  const lines: string[] = [];
  lines.push("# Configured Research Sources\n");
  for (const s of statuses) {
    const badge = s.available && s.configured ? "✅ active" : s.available ? "🟡 available (opt-in)" : "⚪ unconfigured";
    lines.push(`- **${s.name}** (\`${s.id}\`): ${badge}`);
    if (s.backend) lines.push(`  - Backend: ${s.backend}`);
    if (s.reason) lines.push(`  - Status: ${s.reason}`);
    lines.push(`  - Domains: ${s.domains.join(", ")}`);
    if (s.setupHint) lines.push(`  - Setup: ${s.setupHint}`);
  }
  return lines.join("\n");
}

function formatBookmarkCard(b: SavedBookmark, index?: number): string {
  const prefix = index !== undefined ? `### ${index + 1}. ` : "## ";
  const metaBits = [
    `[${b.kind}]`,
    b.source,
    `origin: ${b.origin}`,
    b.project ? `project: ${b.project}` : null,
    `saved ${formatDate(b.savedAt)}`,
  ].filter(Boolean);

  const lines: string[] = [];
  lines.push(`${prefix}${b.title}`);
  lines.push(`- **ID**: \`${b.id}\` | **URL**: ${b.url}`);
  lines.push(`- **Meta**: ${metaBits.join(" | ")}`);
  if (b.note) {
    lines.push(`- **Note**: ${b.note}`);
  }
  if (b.summary) {
    lines.push(`- **Summary**: ${b.summary}`);
  }
  if (b.tags.length > 0) {
    lines.push(`- **Tags**: ${b.tags.join(", ")}`);
  }
  const notableLinks = b.linkedArtifacts
    .filter((l) => l.url !== b.url && l.type !== "other")
    .slice(0, 5);
  if (notableLinks.length > 0) {
    lines.push(
      `- **Linked**: ${notableLinks.map((l) => `${l.label || l.type}: ${l.url}`).join(" | ")}`,
    );
  }
  return lines.join("\n");
}

function formatSavedBookmarksInlineSection(matches: BookmarkMatch[]): string[] {
  const lines: string[] = ["\n## From Your Saved Bookmarks"];
  for (const { bookmark: b } of matches) {
    const bits = [
      b.project ? `project: ${b.project}` : null,
      b.tags.length > 0 ? `tags: ${b.tags.slice(0, 5).join(", ")}` : null,
      b.origin !== "manual" ? b.origin : null,
    ].filter(Boolean);
    lines.push(`- **${b.title}** (\`${b.id}\`) — ${b.url}${bits.length ? ` _(${bits.join(" · ")})_` : ""}`);
    if (b.note) lines.push(`  - Note: ${b.note}`);
    else if (b.summary) lines.push(`  - ${b.summary.slice(0, 200)}`);
  }
  return lines;
}

export function formatSaveBookmarkOutput(result: SaveBookmarkResult): string {
  const action = result.created ? "Saved bookmark" : "Updated bookmark";
  const lines: string[] = [`# ${action}`];
  if (result.warning) {
    lines.push(`_Note: ${result.warning}_`);
  }
  lines.push("");
  lines.push(formatBookmarkCard(result.bookmark));
  return lines.join("\n");
}

export function formatSearchBookmarksOutput(result: SearchBookmarksResult): string {
  const lines: string[] = [];
  lines.push(
    result.query
      ? `# Saved Bookmarks matching "${result.query}"`
      : "# Saved Bookmarks",
  );
  lines.push(`Showing **${result.matches.length}** of **${result.totalStored}** saved bookmark(s).`);

  if (result.matches.length === 0) {
    lines.push(
      result.totalStored === 0
        ? "\nNo saved bookmarks yet. Save one with `research save <url-or-id> [note]` or sync stars with `research sync-bookmarks`."
        : "\nNo saved bookmarks matched your query/filters.",
    );
    return lines.join("\n");
  }

  lines.push("");
  for (const [idx, match] of result.matches.entries()) {
    lines.push(formatBookmarkCard(match.bookmark, idx));
    lines.push("");
  }
  return lines.join("\n");
}

export function formatRemoveBookmarkOutput(
  removed: SavedBookmark | undefined,
  target: string,
): string {
  if (!removed) {
    return `No saved bookmark matching "${target}".`;
  }
  return `Removed saved bookmark **${removed.title}** (\`${removed.id}\`).`;
}

export function formatSyncBookmarksOutput(result: SyncBookmarksResult): string {
  const lines: string[] = [];
  lines.push(`# Bookmark Sync (${result.syncedAt.slice(0, 10)})`);
  lines.push(
    `Added **${result.totalAdded}** · Updated **${result.totalUpdated}** · Total stored: **${result.totalStored}**`,
  );

  for (const s of result.sources) {
    lines.push(
      `- **${s.source}**: fetched ${s.fetched} (added ${s.added}, updated ${s.updated})${s.warning ? ` — _${s.warning}_` : ""}`,
    );
  }
  return lines.join("\n");
}
