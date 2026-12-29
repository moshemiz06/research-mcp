import type {
  AdapterStatus,
  ArtifactLink,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { fetchJson, formatError, truncateText } from "../utils/http.js";
import {
  classifyUrl,
  dedupeLinks,
  extractLinksAndKeysFromText,
  normalizeArxivId,
  normalizeGithubRepo,
  recencyToCutoffDate,
} from "../utils/identifiers.js";
import { relaxLexicalQuery, toLexicalQuery } from "../utils/query.js";

interface HfPaperRecord {
  paper?: {
    id: string;
    title: string;
    summary?: string;
    ai_summary?: string;
    ai_keywords?: string[];
    publishedAt?: string;
    upvotes?: number;
    githubRepo?: string;
    githubStars?: number;
    projectPage?: string;
    authors?: Array<{ name?: string; user?: { fullname?: string; name?: string } }>;
  };
  title?: string;
  summary?: string;
  publishedAt?: string;
  numComments?: number;
}

interface HfModelItem {
  id: string;
  author?: string;
  downloads?: number;
  likes?: number;
  gated?: boolean | string;
  pipeline_tag?: string;
  tags?: string[];
  lastModified?: string;
  createdAt?: string;
}

interface HfDatasetItem {
  id: string;
  author?: string;
  downloads?: number;
  likes?: number;
  description?: string;
  tags?: string[];
  lastModified?: string;
  createdAt?: string;
}

interface HfSpaceItem {
  id: string;
  author?: string;
  likes?: number;
  sdk?: string;
  tags?: string[];
  lastModified?: string;
  createdAt?: string;
}

interface HfCollectionItem {
  slug: string;
  title?: string;
  description?: string;
  lastUpdated?: string;
  upvotes?: number;
  owner?: { name?: string; fullname?: string };
  items?: Array<{
    type?: "paper" | "model" | "dataset" | "space" | string;
    id?: string;
    title?: string;
  }>;
}

function hfHeaders(): Record<string, string> {
  const token = process.env.HF_TOKEN || process.env.HUGGINGFACE_TOKEN;
  return token ? { authorization: `Bearer ${token.trim()}` } : {};
}

export function normalizeHfPaper(entry: HfPaperRecord, rank: number): ResearchArtifact | undefined {
  const p = entry.paper;
  if (!p?.id) return undefined;
  const arxivId = normalizeArxivId(p.id) ?? p.id.toLowerCase();
  const canonicalKeys = new Set<string>([`arxiv:${arxivId}`]);
  const links: ArtifactLink[] = [
    { type: "huggingface", url: `https://huggingface.co/papers/${arxivId}`, canonicalKey: `arxiv:${arxivId}` },
    { type: "arxiv", url: `https://arxiv.org/abs/${arxivId}`, canonicalKey: `arxiv:${arxivId}` },
  ];

  if (p.githubRepo) {
    const ghSlug = normalizeGithubRepo(p.githubRepo);
    if (ghSlug) {
      canonicalKeys.add(`github:${ghSlug}`);
      links.push({
        type: "github",
        url: `https://github.com/${ghSlug}`,
        canonicalKey: `github:${ghSlug}`,
        label: p.githubStars !== undefined ? `GitHub (${p.githubStars}★)` : "GitHub",
      });
    }
  }

  if (p.projectPage && /^https?:\/\//i.test(p.projectPage)) {
    const classified = classifyUrl(p.projectPage);
    links.push({
      ...classified.link,
      type: classified.link.type === "other" ? "homepage" : classified.link.type,
    });
    for (const k of classified.canonicalKeys) canonicalKeys.add(k);
  }

  const summaryText = p.ai_summary || p.summary || entry.summary || "";
  const extracted = extractLinksAndKeysFromText(summaryText);
  links.push(...extracted.links);
  for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

  const authors = (p.authors ?? [])
    .map((a) => a.name || a.user?.fullname || a.user?.name)
    .filter((n): n is string => Boolean(n))
    .slice(0, 8);

  return {
    id: `hf:paper:${arxivId}`,
    kind: "paper",
    source: "huggingface",
    title: p.title || entry.title || `arXiv:${arxivId}`,
    url: `https://huggingface.co/papers/${arxivId}`,
    summary: truncateText(summaryText, 600),
    authors,
    publishedAt: p.publishedAt || entry.publishedAt,
    metrics: {
      upvotes: p.upvotes,
      stars: p.githubStars,
      comments: entry.numComments,
    },
    tags: (p.ai_keywords ?? []).slice(0, 8),
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sourceRank: rank,
    meta: {
      arxivId,
      githubRepo: p.githubRepo,
    },
  };
}

export async function fetchHfDailyPapers(limit = 15): Promise<ResearchArtifact[]> {
  const url = `https://huggingface.co/api/daily_papers?limit=${Math.min(Math.max(limit, 1), 50)}`;
  const data = await fetchJson<HfPaperRecord[]>(url, { headers: hfHeaders() });
  return (data ?? [])
    .map((entry, idx) => normalizeHfPaper(entry, idx))
    .filter((a): a is ResearchArtifact => Boolean(a));
}

export class HuggingFaceAdapter implements SourceAdapter {
  readonly id = "huggingface" as const;
  readonly name = "Hugging Face";
  readonly description =
    "All-time AI papers (with linked GitHub repos & upvotes), open models, datasets, Spaces, and curated collections";
  readonly domains = ["ai", "science", "software", "general"] as const satisfies Array<
    "ai" | "science" | "software" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    const hasToken = Boolean(process.env.HF_TOKEN || process.env.HUGGINGFACE_TOKEN);
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: hasToken
        ? "authenticated (HF_TOKEN)"
        : "public API (papers, models, datasets, spaces, collections)",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    const headers = hfHeaders();
    const q = encodeURIComponent(query.query.trim());
    const qLexRaw = toLexicalQuery(query.query, 3) || query.query.trim();
    const qLex = encodeURIComponent(qLexRaw);
    const relaxedRaw = relaxLexicalQuery(query.query);
    const qRelax =
      relaxedRaw && relaxedRaw.toLowerCase() !== qLexRaw.toLowerCase()
        ? encodeURIComponent(relaxedRaw)
        : undefined;
    // Detect exact model/checkpoint identifier tokens (e.g., "Dory2.0-4B", "Qwen4-35B-A3B", "org/model")
    const modelTokenMatch = query.query
      .replace(/[`'"?!,;()[\]{}]/g, " ")
      .split(/\s+/)
      .find(
        (t) =>
          t.length >= 4 &&
          /[a-z]/i.test(t) &&
          /\d/.test(t) &&
          (/[-./]/.test(t) || /[a-z]\d+[bmk]/i.test(t)) &&
          !/^\d{4}\.\d{4,5}/.test(t) &&
          !/^v?\d+(?:\.\d+)+$/.test(t),
      );
    const qModelToken =
      modelTokenMatch && modelTokenMatch.toLowerCase() !== qLexRaw.toLowerCase()
        ? encodeURIComponent(modelTokenMatch)
        : undefined;
    const perKindLimit = Math.max(3, Math.min(Math.ceil(query.limit / 2), 8));
    const sortParam =
      query.sort === "recent" ? "lastModified" : query.sort === "popular" ? "likes" : "downloads";
    const cutoff = recencyToCutoffDate(query.recency);

    const warnings: string[] = [];

    const [
      papersRes,
      modelsRes,
      datasetsRes,
      spacesRes,
      collectionsRes,
      relaxedModelsRes,
      relaxedDatasetsRes,
      tokenModelsRes,
    ] = await Promise.allSettled([
      fetchJson<HfPaperRecord[]>(`https://huggingface.co/api/papers/search?q=${q}`, { headers }),
      fetchJson<HfModelItem[]>(
        `https://huggingface.co/api/models?search=${qLex}&sort=${sortParam}&direction=-1&limit=${perKindLimit}&expand[]=gated&expand[]=createdAt&expand[]=lastModified&expand[]=downloads&expand[]=likes&expand[]=pipeline_tag&expand[]=tags&expand[]=author`,
        { headers },
      ),
      fetchJson<HfDatasetItem[]>(
        `https://huggingface.co/api/datasets?search=${qLex}&sort=${sortParam}&direction=-1&limit=${Math.min(perKindLimit, 5)}`,
        { headers },
      ),
      fetchJson<HfSpaceItem[]>(
        `https://huggingface.co/api/spaces?search=${qLex}&sort=likes&direction=-1&limit=${Math.min(perKindLimit, 4)}`,
        { headers },
      ),
      fetchJson<HfCollectionItem[]>(
        `https://huggingface.co/api/collections?q=${qLex}&limit=${Math.min(perKindLimit, 4)}`,
        { headers },
      ),
      qRelax
        ? fetchJson<HfModelItem[]>(
            `https://huggingface.co/api/models?search=${qRelax}&sort=downloads&direction=-1&limit=4&expand[]=gated&expand[]=createdAt&expand[]=lastModified&expand[]=downloads&expand[]=likes&expand[]=pipeline_tag&expand[]=tags&expand[]=author`,
            { headers },
          )
        : Promise.resolve([] as HfModelItem[]),
      qRelax
        ? fetchJson<HfDatasetItem[]>(
            `https://huggingface.co/api/datasets?search=${qRelax}&sort=downloads&direction=-1&limit=4`,
            { headers },
          )
        : Promise.resolve([] as HfDatasetItem[]),
      qModelToken
        ? fetchJson<HfModelItem[]>(
            `https://huggingface.co/api/models?search=${qModelToken}&sort=downloads&direction=-1&limit=6&expand[]=gated&expand[]=createdAt&expand[]=lastModified&expand[]=downloads&expand[]=likes&expand[]=pipeline_tag&expand[]=tags&expand[]=author`,
            { headers },
          )
        : Promise.resolve([] as HfModelItem[]),
    ]);

    const artifacts: ResearchArtifact[] = [];

    if (papersRes.status === "fulfilled") {
      const papers = (papersRes.value ?? [])
        .slice(0, perKindLimit)
        .map((entry, idx) => normalizeHfPaper(entry, idx))
        .filter((a): a is ResearchArtifact => Boolean(a));
      artifacts.push(...papers);
    } else {
      warnings.push(`papers: ${formatError(papersRes.reason)}`);
    }

    if (modelsRes.status === "fulfilled" || tokenModelsRes.status === "fulfilled") {
      const mergedModels: HfModelItem[] = [];
      const seenModelIds = new Set<string>();
      const pushModels = (list?: HfModelItem[]) => {
        for (const m of list ?? []) {
          const key = m.id.toLowerCase();
          if (!seenModelIds.has(key)) {
            seenModelIds.add(key);
            mergedModels.push(m);
          }
        }
      };
      if (tokenModelsRes.status === "fulfilled") pushModels(tokenModelsRes.value);
      if (modelsRes.status === "fulfilled") pushModels(modelsRes.value);
      if (relaxedModelsRes.status === "fulfilled") pushModels(relaxedModelsRes.value);
      for (const [idx, model] of mergedModels.entries()) {
        const slug = model.id.toLowerCase();
        const canonicalKeys = new Set<string>([`hf:model:${slug}`]);
        const links: ArtifactLink[] = [
          { type: "huggingface", url: `https://huggingface.co/${model.id}`, canonicalKey: `hf:model:${slug}` },
        ];
        // HF models often tag their paper as "arxiv:2501.12345"
        for (const tag of model.tags ?? []) {
          if (tag.toLowerCase().startsWith("arxiv:")) {
            const arxivId = normalizeArxivId(tag);
            if (arxivId) {
              canonicalKeys.add(`arxiv:${arxivId}`);
              links.push({
                type: "arxiv",
                url: `https://arxiv.org/abs/${arxivId}`,
                canonicalKey: `arxiv:${arxivId}`,
              });
            }
          }
        }
        const gatedLabel =
          model.gated === false
            ? "Access: public (ungated)"
            : model.gated
              ? `Access: gated (${String(model.gated)})`
              : null;
        const createdDate = model.createdAt ? `Created: ${model.createdAt.slice(0, 10)}` : null;
        artifacts.push({
          id: `hf:model:${slug}`,
          kind: "model",
          source: "huggingface",
          title: model.id,
          url: `https://huggingface.co/${model.id}`,
          summary: [
            gatedLabel,
            createdDate,
            model.pipeline_tag ? `Task: ${model.pipeline_tag}` : null,
            typeof model.downloads === "number"
              ? `${model.downloads.toLocaleString()} downloads`
              : null,
            typeof model.likes === "number" ? `${model.likes} likes` : null,
          ]
            .filter(Boolean)
            .join(" · "),
          authors: model.author ? [model.author] : [model.id.split("/")[0] ?? ""],
          publishedAt: model.createdAt,
          updatedAt: model.lastModified,
          metrics: {
            downloads: typeof model.downloads === "number" ? model.downloads : undefined,
            likes: typeof model.likes === "number" ? model.likes : undefined,
          },
          tags: (model.tags ?? []).filter((t) => !t.startsWith("region:")).slice(0, 8),
          links: dedupeLinks(links),
          canonicalKeys: [...canonicalKeys],
          sourceRank: idx,
        });
      }
    } else {
      warnings.push(`models: ${formatError(modelsRes.reason)}`);
    }

    if (datasetsRes.status === "fulfilled") {
      const mergedDatasets: HfDatasetItem[] = [...(datasetsRes.value ?? [])];
      if (relaxedDatasetsRes.status === "fulfilled") {
        const seenDsIds = new Set(mergedDatasets.map((d) => d.id.toLowerCase()));
        for (const d of relaxedDatasetsRes.value ?? []) {
          if (!seenDsIds.has(d.id.toLowerCase())) {
            seenDsIds.add(d.id.toLowerCase());
            mergedDatasets.push(d);
          }
        }
      }
      for (const [idx, ds] of mergedDatasets.entries()) {
        const slug = ds.id.toLowerCase();
        const canonicalKeys = new Set<string>([`hf:dataset:${slug}`]);
        const links: ArtifactLink[] = [
          {
            type: "huggingface",
            url: `https://huggingface.co/datasets/${ds.id}`,
            canonicalKey: `hf:dataset:${slug}`,
          },
        ];
        for (const tag of ds.tags ?? []) {
          if (tag.toLowerCase().startsWith("arxiv:")) {
            const arxivId = normalizeArxivId(tag);
            if (arxivId) {
              canonicalKeys.add(`arxiv:${arxivId}`);
              links.push({
                type: "arxiv",
                url: `https://arxiv.org/abs/${arxivId}`,
                canonicalKey: `arxiv:${arxivId}`,
              });
            }
          }
        }
        artifacts.push({
          id: `hf:dataset:${slug}`,
          kind: "dataset",
          source: "huggingface",
          title: `dataset: ${ds.id}`,
          url: `https://huggingface.co/datasets/${ds.id}`,
          summary: truncateText(
            ds.description ||
              [
                typeof ds.downloads === "number"
                  ? `${ds.downloads.toLocaleString()} downloads`
                  : null,
                typeof ds.likes === "number" ? `${ds.likes} likes` : null,
              ]
                .filter(Boolean)
                .join(" · ") ||
              "Hugging Face dataset",
            450,
          ),
          authors: ds.author ? [ds.author] : [ds.id.split("/")[0] ?? ""],
          publishedAt: ds.createdAt,
          updatedAt: ds.lastModified,
          metrics: {
            downloads: typeof ds.downloads === "number" ? ds.downloads : undefined,
            likes: typeof ds.likes === "number" ? ds.likes : undefined,
          },
          tags: (ds.tags ?? []).filter((t) => !t.startsWith("region:")).slice(0, 8),
          links: dedupeLinks(links),
          canonicalKeys: [...canonicalKeys],
          sourceRank: idx + 2,
        });
      }
    } else {
      warnings.push(`datasets: ${formatError(datasetsRes.reason)}`);
    }

    if (spacesRes.status === "fulfilled") {
      for (const [idx, space] of (spacesRes.value ?? []).entries()) {
        const slug = space.id.toLowerCase();
        artifacts.push({
          id: `hf:space:${slug}`,
          kind: "space",
          source: "huggingface",
          title: `Space: ${space.id}`,
          url: `https://huggingface.co/spaces/${space.id}`,
          summary: [
            space.sdk ? `SDK: ${space.sdk}` : "Hugging Face Space",
            space.likes !== undefined ? `${space.likes} likes` : null,
          ]
            .filter(Boolean)
            .join(" · "),
          authors: space.author ? [space.author] : [space.id.split("/")[0] ?? ""],
          publishedAt: space.createdAt,
          updatedAt: space.lastModified,
          metrics: {
            likes: space.likes,
          },
          tags: (space.tags ?? []).filter((t) => !t.startsWith("region:")).slice(0, 6),
          links: [
            {
              type: "huggingface",
              url: `https://huggingface.co/spaces/${space.id}`,
              canonicalKey: `hf:space:${slug}`,
            },
          ],
          canonicalKeys: [`hf:space:${slug}`],
          sourceRank: idx + 3,
        });
      }
    } else {
      warnings.push(`spaces: ${formatError(spacesRes.reason)}`);
    }

    if (collectionsRes.status === "fulfilled") {
      for (const [idx, col] of (collectionsRes.value ?? []).entries()) {
        if (!col.slug) continue;
        const colUrl = `https://huggingface.co/collections/${col.slug}`;
        const canonicalKeys = new Set<string>([`hf:collection:${col.slug.toLowerCase()}`]);
        const links: ArtifactLink[] = [
          {
            type: "huggingface",
            url: colUrl,
            label: "HF Collection",
            canonicalKey: `hf:collection:${col.slug.toLowerCase()}`,
          },
        ];

        const itemLabels: string[] = [];
        for (const item of (col.items ?? []).slice(0, 8)) {
          if (!item.id) continue;
          // Keep collection members as links ONLY (not canonicalKeys) so a collection never collapses
          // independent papers/models into one cluster or marks unrelated papers seen in radar.
          if (item.type === "paper") {
            const arxivId = normalizeArxivId(item.id);
            if (arxivId) {
              links.push({
                type: "arxiv",
                url: `https://arxiv.org/abs/${arxivId}`,
                canonicalKey: `arxiv:${arxivId}`,
              });
              itemLabels.push(`paper:${arxivId}`);
            }
          } else if (item.type === "model") {
            links.push({
              type: "huggingface",
              url: `https://huggingface.co/${item.id}`,
              canonicalKey: `hf:model:${item.id.toLowerCase()}`,
            });
            itemLabels.push(`model:${item.id}`);
          } else if (item.type === "dataset") {
            links.push({
              type: "huggingface",
              url: `https://huggingface.co/datasets/${item.id}`,
              canonicalKey: `hf:dataset:${item.id.toLowerCase()}`,
            });
            itemLabels.push(`dataset:${item.id}`);
          } else if (item.type === "space") {
            links.push({
              type: "huggingface",
              url: `https://huggingface.co/spaces/${item.id}`,
              canonicalKey: `hf:space:${item.id.toLowerCase()}`,
            });
            itemLabels.push(`space:${item.id}`);
          }
        }

        const ownerLabel = col.owner?.fullname || col.owner?.name;
        const summary = col.description
          ? `${col.description}${itemLabels.length ? ` (${col.items?.length ?? itemLabels.length} items: ${itemLabels.slice(0, 4).join(", ")})` : ""}`
          : `Curated HF collection with ${col.items?.length ?? 0} items${itemLabels.length ? `: ${itemLabels.slice(0, 5).join(", ")}` : ""}`;

        artifacts.push({
          id: `hf:collection:${col.slug.toLowerCase()}`,
          kind: "dataset",
          source: "huggingface",
          title: `Collection: ${col.title || col.slug}`,
          url: colUrl,
          summary: truncateText(summary, 500),
          authors: ownerLabel ? [ownerLabel] : [],
          updatedAt: col.lastUpdated,
          metrics: {
            upvotes: col.upvotes,
          },
          tags: ["hf-collection"],
          links: dedupeLinks(links),
          canonicalKeys: [...canonicalKeys],
          sourceRank: idx + 2,
          meta: { itemCount: col.items?.length ?? 0 },
        });
      }
    } else {
      warnings.push(`collections: ${formatError(collectionsRes.reason)}`);
    }

    const filtered = cutoff
      ? artifacts.filter((a) => {
          const d = a.updatedAt || a.publishedAt;
          if (!d) return true;
          const ts = Date.parse(d);
          return Number.isNaN(ts) || ts >= cutoff.getTime();
        })
      : artifacts;

    return {
      source: this.id,
      artifacts: filtered,
      durationMs: Date.now() - started,
      warning: warnings.length > 0 ? `Hugging Face partial warning (${warnings.join("; ")})` : undefined,
    };
  }
}
