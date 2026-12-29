import { extractText } from "unpdf";
import type { ArtifactLink, InspectionResult } from "../types.js";
import {
  USER_AGENT,
  fetchJson,
  fetchText,
  stripHtml,
  stripMarkdownBoilerplate,
  truncateText,
} from "../utils/http.js";
import {
  classifyUrl,
  dedupeLinks,
  extractLinksAndKeysFromText,
  normalizeArxivId,
  normalizeDoi,
  normalizeGithubRepo,
} from "../utils/identifiers.js";
import { parseArxivFeed } from "../sources/arxiv.js";
import { githubHeaders } from "../sources/github.js";
import {
  normalizeOpenAlexWork,
  openAlexParams,
  type OpenAlexWork,
} from "../sources/openalex.js";
import type { OpenReviewNote } from "../sources/openreview.js";
import { inspectRedditThread } from "../sources/reddit.js";
import { inspectYouTubeVideo } from "../sources/youtube.js";

const MAX_PDF_BYTES = 15 * 1024 * 1024;

async function extractPdfTextFromUrl(pdfUrl: string, maxChars: number): Promise<string> {
  const res = await fetch(pdfUrl, {
    headers: { "user-agent": USER_AGENT, accept: "application/pdf, */*;q=0.5" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching PDF ${pdfUrl}`);
  }
  const lenHeader = Number(res.headers.get("content-length") ?? "0");
  if (lenHeader > MAX_PDF_BYTES) {
    throw new Error(`PDF exceeds 15MB limit (${Math.round(lenHeader / 1024 / 1024)}MB)`);
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_PDF_BYTES) {
    throw new Error(`PDF exceeds 15MB limit`);
  }
  const { text } = await extractText(buf, { mergePages: true });
  const cleaned = String(text ?? "")
    .replace(/\r/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return truncateText(cleaned, maxChars);
}

interface GithubRepoDetail {
  full_name: string;
  html_url: string;
  description: string | null;
  homepage: string | null;
  stargazers_count: number;
  forks_count: number;
  open_issues_count: number;
  language: string | null;
  topics?: string[];
  default_branch?: string;
  license?: { spdx_id?: string | null; name?: string | null } | null;
  created_at: string;
  pushed_at: string;
  owner?: { login?: string };
}

interface GithubReadmeResponse {
  content?: string;
  encoding?: string;
  name?: string;
}

interface GithubContentItem {
  name: string;
  path?: string;
  type: "file" | "dir" | string;
  size?: number;
  content?: string;
  encoding?: string;
  html_url?: string;
}

interface GithubRelease {
  tag_name?: string;
  name?: string;
  published_at?: string;
  body?: string;
  html_url?: string;
}

async function inspectGithubIssue(
  slug: string,
  issueNumber: string,
  maxChars: number,
): Promise<InspectionResult> {
  const headers = await githubHeaders();
  const baseUrl = `https://api.github.com/repos/${slug}/issues/${issueNumber}`;
  const [issueRes, commentsRes] = await Promise.allSettled([
    fetchJson<{
      number: number;
      title: string;
      html_url: string;
      state: string;
      body?: string | null;
      created_at: string;
      updated_at: string;
      comments: number;
      user?: { login?: string };
      labels?: Array<{ name?: string }>;
      reactions?: { total_count?: number };
      pull_request?: unknown;
    }>(baseUrl, { headers }),
    fetchJson<
      Array<{
        user?: { login?: string };
        body?: string;
        created_at?: string;
      }>
    >(`${baseUrl}/comments?per_page=15`, { headers }),
  ]);

  if (issueRes.status === "rejected") {
    throw new Error(`Could not load GitHub issue ${slug}#${issueNumber}: ${String(issueRes.reason)}`);
  }
  const issue = issueRes.value;
  const canonicalKeys = new Set<string>([`ghissue:${slug}#${issue.number}`]);
  const links: ArtifactLink[] = [
    { type: "discussion", url: issue.html_url, label: `${issue.pull_request ? "PR" : "Issue"} #${issue.number}` },
    { type: "github", url: `https://github.com/${slug}`, canonicalKey: `github:${slug}` },
  ];

  const sections: Array<{ heading: string; content: string }> = [];
  if (issue.body) {
    const extracted = extractLinksAndKeysFromText(issue.body.slice(0, 20_000));
    links.push(...extracted.links);
    sections.push({
      heading: issue.pull_request ? "Pull Request Description" : "Issue Description",
      content: truncateText(issue.body, Math.floor(maxChars * 0.55)),
    });
  }

  if (commentsRes.status === "fulfilled" && Array.isArray(commentsRes.value) && commentsRes.value.length > 0) {
    const commentLines = commentsRes.value
      .filter((c) => Boolean(c.body?.trim()))
      .slice(0, 12)
      .map((c) => `- **${c.user?.login ?? "anon"}** (${c.created_at?.slice(0, 10) ?? ""}): ${truncateText(c.body!.trim(), 500)}`);
    if (commentLines.length > 0) {
      sections.push({
        heading: `Comments (${commentLines.length} shown)`,
        content: truncateText(commentLines.join("\n"), Math.floor(maxChars * 0.5)),
      });
    }
  }

  return {
    target: `ghissue:${slug}#${issue.number}`,
    kind: "discussion",
    source: "github_issues",
    title: `[${slug}#${issue.number}] ${issue.title}`,
    url: issue.html_url,
    summary: issue.body ? truncateText(issue.body, 350) : undefined,
    authors: issue.user?.login ? [issue.user.login] : [],
    publishedAt: issue.created_at,
    updatedAt: issue.updated_at,
    metrics: {
      likes: issue.reactions?.total_count,
      comments: issue.comments,
    },
    tags: [
      issue.state,
      ...(issue.labels ?? []).map((l) => l.name).filter((n): n is string => Boolean(n)),
    ],
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections,
  };
}

async function inspectGithubRepo(
  slug: string,
  maxChars: number,
  options: { path?: string; ref?: string; clean?: boolean } = {},
): Promise<InspectionResult> {
  const headers = await githubHeaders();
  const baseUrl = `https://api.github.com/repos/${slug}`;
  const cleanPath = options.path?.replace(/^\/+|\/+$/g, "");
  const refQuery = options.ref ? `?ref=${encodeURIComponent(options.ref)}` : "";

  if (cleanPath) {
    const encodedPath = cleanPath
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const [repoRes, targetRes] = await Promise.allSettled([
      fetchJson<GithubRepoDetail>(baseUrl, { headers }),
      fetchJson<GithubContentItem | GithubContentItem[]>(
        `${baseUrl}/contents/${encodedPath}${refQuery}`,
        { headers },
      ),
    ]);

    if (targetRes.status === "rejected") {
      throw new Error(
        `Could not load path "${cleanPath}" in GitHub repo ${slug}: ${String(targetRes.reason)}`,
      );
    }

    const r = repoRes.status === "fulfilled" ? repoRes.value : undefined;
    const item = targetRes.value;
    const sections: Array<{ heading: string; content: string }> = [];
    const links: ArtifactLink[] = [
      { type: "github", url: `https://github.com/${slug}`, canonicalKey: `github:${slug}` },
    ];
    const canonicalKeys = new Set<string>([`github:${slug}`]);

    if (Array.isArray(item)) {
      const listing = item
        .slice(0, 80)
        .map(
          (entry) =>
            `${entry.type === "dir" ? "📁" : "📄"} ${entry.name}${entry.type === "file" && entry.size !== undefined ? ` (${entry.size} B)` : ""}`,
        )
        .join("\n");
      sections.push({ heading: `Directory: ${cleanPath}/ (${item.length} entries)`, content: listing });

      // Automatically preview a README inside the directory if present
      const readmeEntry = item.find((e) => e.type === "file" && /^readme(\.md|\.rst|\.txt)?$/i.test(e.name));
      if (readmeEntry?.path) {
        const subReadme = await fetchJson<GithubContentItem>(
          `${baseUrl}/contents/${readmeEntry.path.split("/").map(encodeURIComponent).join("/")}${refQuery}`,
          { headers },
        ).catch(() => undefined);
        if (subReadme?.content) {
          const decoded =
            subReadme.encoding === "base64"
              ? Buffer.from(subReadme.content, "base64").toString("utf8")
              : subReadme.content;
          const text = options.clean ? stripMarkdownBoilerplate(decoded) : decoded;
          sections.push({
            heading: `${cleanPath}/${readmeEntry.name}`,
            content: truncateText(text, maxChars),
          });
        }
      }
    } else {
      const decoded =
        item.content && item.encoding === "base64"
          ? Buffer.from(item.content, "base64").toString("utf8")
          : (item.content ?? "");
      if (decoded) {
        const extracted = extractLinksAndKeysFromText(decoded.slice(0, 20_000));
        links.push(...extracted.links);
        for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
        const text =
          options.clean && /\.md$/i.test(item.name) ? stripMarkdownBoilerplate(decoded) : decoded;
        sections.push({
          heading: `File: ${cleanPath}${item.size !== undefined ? ` (${item.size} B)` : ""}`,
          content: truncateText(text, maxChars),
        });
      }
    }

    const branch = options.ref || r?.default_branch || "main";
    const targetUrl = Array.isArray(item)
      ? `https://github.com/${slug}/tree/${branch}/${cleanPath}`
      : (item.html_url || `https://github.com/${slug}/blob/${branch}/${cleanPath}`);

    return {
      target: `github:${slug}/${cleanPath}`,
      kind: "repo",
      source: "github",
      title: `${r?.full_name || slug} — ${cleanPath}`,
      url: targetUrl,
      summary: r?.description ?? undefined,
      authors: r?.owner?.login ? [r.owner.login] : [],
      updatedAt: r?.pushed_at,
      metrics: r ? { stars: r.stargazers_count, forks: r.forks_count } : undefined,
      tags: r ? [...(r.language ? [r.language] : []), ...(r.topics ?? [])] : [],
      links: dedupeLinks(links),
      canonicalKeys: [...canonicalKeys],
      sections,
    };
  }

  const [repo, readmeRes, treeRes, releaseRes] = await Promise.allSettled([
    fetchJson<GithubRepoDetail>(baseUrl, { headers }),
    fetchJson<GithubReadmeResponse>(`${baseUrl}/readme`, { headers }),
    fetchJson<GithubContentItem[]>(`${baseUrl}/contents`, { headers }),
    fetchJson<GithubRelease>(`${baseUrl}/releases/latest`, { headers }),
  ]);

  if (repo.status === "rejected") {
    throw new Error(`Could not load GitHub repo ${slug}: ${String(repo.reason)}`);
  }

  const r = repo.value;
  const canonicalKeys = new Set<string>([`github:${slug}`]);
  const links: ArtifactLink[] = [
    { type: "github", url: r.html_url, canonicalKey: `github:${slug}` },
  ];

  if (r.homepage && /^https?:\/\//i.test(r.homepage)) {
    const c = classifyUrl(r.homepage);
    links.push({ ...c.link, type: c.link.type === "other" ? "homepage" : c.link.type });
    for (const k of c.canonicalKeys) canonicalKeys.add(k);
  }

  const sections: Array<{ heading: string; content: string }> = [];

  if (treeRes.status === "fulfilled" && Array.isArray(treeRes.value)) {
    const entries = treeRes.value
      .slice(0, 40)
      .map((item) => `${item.type === "dir" ? "📁" : "📄"} ${item.name}`)
      .join(", ");
    sections.push({ heading: "Top-level structure", content: entries });
  }

  // Detect dual-license files (e.g. LICENSE-MIT + LICENSE-APACHE) when GitHub API only exposes one SPDX ID
  let licenseLabel = r.license?.spdx_id ?? r.license?.name ?? undefined;
  if (treeRes.status === "fulfilled" && Array.isArray(treeRes.value)) {
    const licenseFiles = treeRes.value
      .filter((item) => item.type === "file" && /^licen[cs]e[-_.]/i.test(item.name))
      .map((item) => item.name);
    if (licenseFiles.length >= 2) {
      const joined = licenseFiles.join(", ");
      licenseLabel = licenseLabel
        ? `${licenseLabel} (dual/multi-license files: ${joined})`
        : joined;
    }
  }

  if (releaseRes.status === "fulfilled" && releaseRes.value?.tag_name) {
    const rel = releaseRes.value;
    const notes = rel.body ? `\n${truncateText(rel.body, 900)}` : "";
    sections.push({
      heading: `Latest release (${rel.tag_name})`,
      content: `${rel.name || rel.tag_name} (${rel.published_at?.slice(0, 10) ?? ""})${notes}`,
    });
  }

  if (readmeRes.status === "fulfilled" && readmeRes.value?.content) {
    const decoded =
      readmeRes.value.encoding === "base64"
        ? Buffer.from(readmeRes.value.content, "base64").toString("utf8")
        : readmeRes.value.content;
    const extracted = extractLinksAndKeysFromText(decoded);
    links.push(...extracted.links);
    for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
    const cleaned = options.clean ? stripMarkdownBoilerplate(decoded) : decoded;
    sections.push({
      heading: readmeRes.value.name || "README",
      content: truncateText(cleaned, maxChars),
    });
  }

  return {
    target: `github:${slug}`,
    kind: "repo",
    source: "github",
    title: r.full_name,
    url: r.html_url,
    summary: r.description ?? undefined,
    authors: r.owner?.login ? [r.owner.login] : [],
    publishedAt: r.created_at,
    updatedAt: r.pushed_at,
    metrics: {
      stars: r.stargazers_count,
      forks: r.forks_count,
    },
    tags: [...(r.language ? [r.language] : []), ...(r.topics ?? [])],
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections,
    meta: {
      defaultBranch: r.default_branch,
      license: licenseLabel,
      openIssues: r.open_issues_count,
    },
  };
}

interface HfPaperDetail {
  id: string;
  title?: string;
  summary?: string;
  ai_summary?: string;
  ai_keywords?: string[];
  upvotes?: number;
  githubRepo?: string;
  githubStars?: number;
  projectPage?: string;
  publishedAt?: string;
  authors?: Array<{ name?: string }>;
  linkedModels?: Array<{ id?: string }>;
  linkedDatasets?: Array<{ id?: string }>;
  linkedSpaces?: Array<{ id?: string }>;
}

async function inspectArxivPaper(
  arxivId: string,
  maxChars: number,
  includeFullText: boolean,
): Promise<InspectionResult> {
  const oaParams = openAlexParams();
  const oaUrl = `https://api.openalex.org/works/https://doi.org/10.48550/arxiv.${arxivId}${oaParams.toString() ? `?${oaParams.toString()}` : ""}`;

  const [arxivRes, hfRes, oaRes, htmlRes] = await Promise.allSettled([
    fetchText(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`, {
      timeoutMs: 12_000,
    }),
    fetchJson<HfPaperDetail>(`https://huggingface.co/api/papers/${encodeURIComponent(arxivId)}`, {
      timeoutMs: 8_000,
    }),
    fetchJson<OpenAlexWork>(oaUrl, { timeoutMs: 8_000 }),
    includeFullText
      ? fetchText(`https://arxiv.org/html/${encodeURIComponent(arxivId)}`, { timeoutMs: 12_000 })
      : Promise.resolve(""),
  ]);

  const arxivPaper = arxivRes.status === "fulfilled" ? parseArxivFeed(arxivRes.value)[0] : undefined;
  const hfPaper = hfRes.status === "fulfilled" ? hfRes.value : undefined;
  const oaWork = oaRes.status === "fulfilled" ? normalizeOpenAlexWork(oaRes.value, 0) : undefined;

  if (!arxivPaper && !hfPaper && !oaWork) {
    throw new Error(`Could not load paper arXiv:${arxivId}`);
  }

  const canonicalKeys = new Set<string>([
    `arxiv:${arxivId}`,
    ...(arxivPaper?.canonicalKeys ?? []),
    ...(oaWork?.canonicalKeys ?? []),
  ]);

  const links: ArtifactLink[] = [
    { type: "arxiv", url: `https://arxiv.org/abs/${arxivId}`, canonicalKey: `arxiv:${arxivId}` },
    { type: "pdf", url: `https://arxiv.org/pdf/${arxivId}.pdf`, canonicalKey: `arxiv:${arxivId}` },
    ...(arxivPaper?.links ?? []),
    ...(oaWork?.links ?? []),
  ];

  const sections: Array<{ heading: string; content: string }> = [];

  if (hfPaper) {
    links.push({
      type: "huggingface",
      url: `https://huggingface.co/papers/${arxivId}`,
      label: hfPaper.upvotes !== undefined ? `HF Paper (${hfPaper.upvotes} upvotes)` : "HF Paper",
      canonicalKey: `arxiv:${arxivId}`,
    });
    if (hfPaper.githubRepo) {
      const ghSlug = normalizeGithubRepo(hfPaper.githubRepo);
      if (ghSlug) {
        canonicalKeys.add(`github:${ghSlug}`);
        links.push({
          type: "github",
          url: `https://github.com/${ghSlug}`,
          label:
            hfPaper.githubStars !== undefined
              ? `Official repo (${hfPaper.githubStars}★)`
              : "Official repo",
          canonicalKey: `github:${ghSlug}`,
        });
      }
    }
    if (hfPaper.projectPage && /^https?:\/\//i.test(hfPaper.projectPage)) {
      const c = classifyUrl(hfPaper.projectPage);
      links.push({ ...c.link, type: c.link.type === "other" ? "homepage" : c.link.type });
      for (const k of c.canonicalKeys) canonicalKeys.add(k);
    }
    if (hfPaper.ai_summary) {
      sections.push({ heading: "Hugging Face AI Summary", content: hfPaper.ai_summary });
    }
    const hfArtifacts: string[] = [];
    for (const m of (hfPaper.linkedModels ?? []).slice(0, 5)) {
      if (m.id) {
        hfArtifacts.push(`Model: https://huggingface.co/${m.id}`);
        links.push({
          type: "huggingface",
          url: `https://huggingface.co/${m.id}`,
          canonicalKey: `hf:model:${m.id.toLowerCase()}`,
        });
      }
    }
    for (const d of (hfPaper.linkedDatasets ?? []).slice(0, 5)) {
      if (d.id) {
        hfArtifacts.push(`Dataset: https://huggingface.co/datasets/${d.id}`);
        links.push({
          type: "huggingface",
          url: `https://huggingface.co/datasets/${d.id}`,
          canonicalKey: `hf:dataset:${d.id.toLowerCase()}`,
        });
      }
    }
    for (const s of (hfPaper.linkedSpaces ?? []).slice(0, 5)) {
      if (s.id) {
        hfArtifacts.push(`Space: https://huggingface.co/spaces/${s.id}`);
        links.push({
          type: "huggingface",
          url: `https://huggingface.co/spaces/${s.id}`,
          canonicalKey: `hf:space:${s.id.toLowerCase()}`,
        });
      }
    }
    if (hfArtifacts.length > 0) {
      sections.push({ heading: "Linked Hugging Face Artifacts", content: hfArtifacts.join("\n") });
    }
  }

  const abstractText = arxivPaper?.summary || hfPaper?.summary || oaWork?.summary || "";
  if (abstractText) {
    sections.push({ heading: "Abstract", content: abstractText });
  }

  if (arxivPaper?.meta?.comment) {
    sections.push({ heading: "Author Comment", content: String(arxivPaper.meta.comment) });
  }

  if (includeFullText) {
    let addedFullText = false;
    if (htmlRes.status === "fulfilled" && htmlRes.value) {
      const mainMatch = htmlRes.value.match(/<article[\s\S]*?<\/article>/i);
      const cleaned = stripHtml(mainMatch?.[0] ?? htmlRes.value);
      if (cleaned.length > 200) {
        const extracted = extractLinksAndKeysFromText(cleaned.slice(0, 25_000));
        links.push(...extracted.links);
        for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
        sections.push({
          heading: "Paper HTML Excerpt",
          content: truncateText(cleaned, maxChars),
        });
        addedFullText = true;
      }
    }
    if (!addedFullText) {
      const pdfText = await extractPdfTextFromUrl(
        `https://arxiv.org/pdf/${encodeURIComponent(arxivId)}.pdf`,
        maxChars,
      ).catch(() => "");
      if (pdfText.length > 200) {
        const extracted = extractLinksAndKeysFromText(pdfText.slice(0, 20_000));
        links.push(...extracted.links);
        for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
        sections.push({
          heading: "Paper PDF Excerpt",
          content: pdfText,
        });
      }
    }
  }

  return {
    target: `arxiv:${arxivId}`,
    kind: "paper",
    source: "arxiv",
    title: arxivPaper?.title || hfPaper?.title || oaWork?.title || `arXiv:${arxivId}`,
    url: `https://arxiv.org/abs/${arxivId}`,
    summary: truncateText(abstractText, 400),
    authors:
      arxivPaper?.authors?.length
        ? arxivPaper.authors
        : (hfPaper?.authors ?? []).map((a) => a.name).filter((n): n is string => Boolean(n)),
    publishedAt: arxivPaper?.publishedAt || hfPaper?.publishedAt || oaWork?.publishedAt,
    updatedAt: arxivPaper?.updatedAt,
    metrics: {
      citations: oaWork?.metrics.citations,
      upvotes: hfPaper?.upvotes,
      stars: hfPaper?.githubStars,
    },
    tags: [
      ...new Set([
        ...(arxivPaper?.tags ?? []),
        ...(hfPaper?.ai_keywords ?? []),
        ...(oaWork?.tags ?? []),
      ]),
    ].slice(0, 10),
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections,
    meta: {
      arxivId,
      openAlexId: oaWork?.meta?.openAlexId,
      githubRepo: hfPaper?.githubRepo,
    },
  };
}

function stripYamlFrontmatter(markdown: string): string {
  const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  if (!match) return markdown;
  const rest = markdown.slice(match[0].length).trimStart();
  return rest.length > 0 ? rest : markdown;
}

async function inspectHuggingFaceEntity(
  kind: "model" | "dataset" | "space",
  slug: string,
  maxChars: number,
  clean = true,
): Promise<InspectionResult> {
  const apiPath = kind === "model" ? "models" : kind === "dataset" ? "datasets" : "spaces";
  const webPrefix = kind === "model" ? "" : `${apiPath}/`;
  const webUrl = `https://huggingface.co/${webPrefix}${slug}`;
  const rawReadmeUrl = `https://huggingface.co/${webPrefix}${slug}/raw/main/README.md`;
  const rawConfigUrl = `https://huggingface.co/${slug}/raw/main/config.json`;

  const [metaRes, readmeRes, configRes] = await Promise.allSettled([
    fetchJson<Record<string, unknown>>(`https://huggingface.co/api/${apiPath}/${slug}`, {
      timeoutMs: 8_000,
    }),
    fetchText(rawReadmeUrl, { timeoutMs: 8_000 }),
    kind === "model"
      ? fetchJson<Record<string, unknown>>(rawConfigUrl, { timeoutMs: 6_000 })
      : Promise.resolve(undefined),
  ]);

  if (metaRes.status === "rejected" && readmeRes.status === "rejected") {
    throw new Error(`Could not load Hugging Face ${kind} ${slug}`);
  }

  const meta = metaRes.status === "fulfilled" ? metaRes.value : {};
  const readmeRaw = readmeRes.status === "fulfilled" ? readmeRes.value : "";
  const config =
    configRes.status === "fulfilled" && configRes.value && typeof configRes.value === "object"
      ? (configRes.value as Record<string, unknown>)
      : undefined;

  const canonicalKeys = new Set<string>([`hf:${kind}:${slug.toLowerCase()}`]);
  const links: ArtifactLink[] = [
    { type: "huggingface", url: webUrl, canonicalKey: `hf:${kind}:${slug.toLowerCase()}` },
  ];
  if (config) {
    links.push({ type: "huggingface", url: rawConfigUrl, label: "config.json" });
  }

  const tags = Array.isArray(meta.tags)
    ? (meta.tags as unknown[]).filter((t): t is string => typeof t === "string")
    : [];
  let license: string | undefined;
  const cardData = meta.cardData as Record<string, unknown> | undefined;
  if (typeof cardData?.license === "string" && cardData.license.trim()) {
    license = cardData.license.trim();
  } else if (Array.isArray(cardData?.license)) {
    license = (cardData.license as unknown[]).filter((v): v is string => typeof v === "string").join(", ");
  } else {
    const licTag = tags.find((t) => t.startsWith("license:"));
    if (licTag) license = licTag.slice("license:".length);
  }

  for (const tag of tags) {
    if (tag.toLowerCase().startsWith("arxiv:")) {
      const id = normalizeArxivId(tag);
      if (id) {
        canonicalKeys.add(`arxiv:${id}`);
        links.push({ type: "arxiv", url: `https://arxiv.org/abs/${id}`, canonicalKey: `arxiv:${id}` });
      }
    }
  }

  const readmeBody = readmeRaw ? stripYamlFrontmatter(readmeRaw) : "";
  if (readmeBody) {
    const extracted = extractLinksAndKeysFromText(readmeBody);
    links.push(...extracted.links);
    for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
  }

  const sections: Array<{ heading: string; content: string }> = [];
  if (config) {
    const configFields: Array<[string, unknown]> = [
      ["architectures", Array.isArray(config.architectures) ? config.architectures.join(", ") : undefined],
      ["model_type", config.model_type],
      ["hidden_size", config.hidden_size],
      ["max_position_embeddings", config.max_position_embeddings],
      ["num_hidden_layers", config.num_hidden_layers],
      ["num_attention_heads", config.num_attention_heads],
      ["vocab_size", config.vocab_size],
      ["torch_dtype", config.torch_dtype],
      ["pipeline_tag", meta.pipeline_tag],
    ];
    const configLines = configFields
      .filter(([, val]) => val !== undefined && val !== null && val !== "")
      .map(([k, val]) => `- **${k}**: \`${String(val)}\``);
    if (configLines.length > 0) {
      sections.push({
        heading: "Model Config (config.json)",
        content: configLines.join("\n"),
      });
    }
  }
  if (readmeBody) {
    const cleaned = clean ? stripMarkdownBoilerplate(readmeBody) : readmeBody;
    sections.push({ heading: "Card / README", content: truncateText(cleaned, maxChars) });
  }

  return {
    target: `hf:${kind}:${slug}`,
    kind,
    source: "huggingface",
    title: String(meta.id || slug),
    url: webUrl,
    summary: typeof meta.description === "string" ? truncateText(meta.description, 400) : undefined,
    authors: typeof meta.author === "string" ? [meta.author] : [slug.split("/")[0] ?? ""],
    publishedAt: typeof meta.createdAt === "string" ? meta.createdAt : undefined,
    updatedAt: typeof meta.lastModified === "string" ? meta.lastModified : undefined,
    metrics: {
      downloads: typeof meta.downloads === "number" ? meta.downloads : undefined,
      likes: typeof meta.likes === "number" ? meta.likes : undefined,
    },
    tags: tags.filter((t) => !t.startsWith("region:")).slice(0, 10),
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections,
    meta: {
      license,
      pipelineTag: typeof meta.pipeline_tag === "string" ? meta.pipeline_tag : undefined,
    },
  };
}

interface HnItemDetail {
  id: number;
  title?: string;
  url?: string;
  text?: string;
  author?: string;
  points?: number;
  created_at?: string;
  children?: HnItemDetail[];
}

function flattenHnComments(children: HnItemDetail[] | undefined, maxComments = 14): string[] {
  if (!children || children.length === 0) return [];
  const out: string[] = [];
  for (const child of children) {
    if (out.length >= maxComments) break;
    if (child.text) {
      const clean = truncateText(stripHtml(child.text), 550);
      out.push(`- **${child.author ?? "anon"}**: ${clean}`);
      // Include top reply if insightful
      const topReply = child.children?.find((r) => Boolean(r.text));
      if (topReply?.text && out.length < maxComments) {
        out.push(
          `  - ↳ **${topReply.author ?? "anon"}**: ${truncateText(stripHtml(topReply.text), 350)}`,
        );
      }
    }
  }
  return out;
}

async function inspectHackerNewsItem(hnId: string, maxChars: number): Promise<InspectionResult> {
  const item = await fetchJson<HnItemDetail>(`https://hn.algolia.com/api/v1/items/${hnId}`);
  const hnUrl = `https://news.ycombinator.com/item?id=${hnId}`;
  const canonicalKeys = new Set<string>([`hn:${hnId}`]);
  const links: ArtifactLink[] = [{ type: "discussion", url: hnUrl, canonicalKey: `hn:${hnId}` }];

  if (item.url && /^https?:\/\//i.test(item.url)) {
    const c = classifyUrl(item.url);
    links.push(c.link);
    for (const k of c.canonicalKeys) canonicalKeys.add(k);
  }

  const sections: Array<{ heading: string; content: string }> = [];
  if (item.text) {
    const storyText = stripHtml(item.text);
    const extracted = extractLinksAndKeysFromText(storyText);
    links.push(...extracted.links);
    for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
    sections.push({ heading: "Post Text", content: truncateText(storyText, 2500) });
  }

  const comments = flattenHnComments(item.children, 16);
  if (comments.length > 0) {
    const combined = comments.join("\n");
    const extracted = extractLinksAndKeysFromText(combined);
    links.push(...extracted.links);
    for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
    sections.push({
      heading: `Top Discussion Comments (${comments.length} shown)`,
      content: truncateText(combined, maxChars),
    });
  }

  return {
    target: `hn:${hnId}`,
    kind: "discussion",
    source: "hackernews",
    title: item.title || `HN #${hnId}`,
    url: hnUrl,
    summary: item.url ? `Discussion of ${item.url}` : undefined,
    authors: item.author ? [item.author] : [],
    publishedAt: item.created_at,
    metrics: {
      points: item.points,
      comments: item.children?.length,
    },
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections,
    meta: { hnId, storyUrl: item.url },
  };
}

async function inspectGenericWebpage(url: string, maxChars: number): Promise<InspectionResult> {
  const html = await fetchText(url, { timeoutMs: 12_000 });
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1] ? stripHtml(titleMatch[1]) : url;
  const text = stripHtml(html);

  const classified = classifyUrl(url);
  const extracted = extractLinksAndKeysFromText(html.slice(0, 60_000));
  const canonicalKeys = new Set<string>([
    ...classified.canonicalKeys,
    ...extracted.canonicalKeys,
  ]);

  return {
    target: url,
    kind: "webpage",
    source: "web",
    title,
    url,
    summary: truncateText(text, 350),
    links: dedupeLinks([classified.link, ...extracted.links]),
    canonicalKeys: [...canonicalKeys],
    sections: [{ heading: "Page Content", content: truncateText(text, maxChars) }],
  };
}

interface HfCollectionDetail {
  slug: string;
  title?: string;
  description?: string;
  lastUpdated?: string;
  upvotes?: number;
  owner?: { name?: string; fullname?: string };
  items?: Array<{
    type?: string;
    id?: string;
    title?: string;
    note?: { text?: string };
  }>;
}

async function inspectHuggingFaceCollection(slug: string): Promise<InspectionResult> {
  const col = await fetchJson<HfCollectionDetail>(
    `https://huggingface.co/api/collections/${slug}`,
    { timeoutMs: 10_000 },
  );
  const url = `https://huggingface.co/collections/${col.slug || slug}`;
  const canonicalKeys = new Set<string>([`hf:collection:${(col.slug || slug).toLowerCase()}`]);
  const links: ArtifactLink[] = [
    { type: "huggingface", url, canonicalKey: `hf:collection:${(col.slug || slug).toLowerCase()}` },
  ];

  const lines: string[] = [];
  for (const item of col.items ?? []) {
    if (!item.id) continue;
    let itemUrl = `https://huggingface.co/${item.id}`;
    if (item.type === "paper") {
      const arxivId = normalizeArxivId(item.id);
      if (arxivId) {
        itemUrl = `https://huggingface.co/papers/${arxivId}`;
        links.push({ type: "arxiv", url: `https://arxiv.org/abs/${arxivId}`, canonicalKey: `arxiv:${arxivId}` });
      }
    } else if (item.type === "dataset") {
      itemUrl = `https://huggingface.co/datasets/${item.id}`;
      links.push({ type: "huggingface", url: itemUrl, canonicalKey: `hf:dataset:${item.id.toLowerCase()}` });
    } else if (item.type === "space") {
      itemUrl = `https://huggingface.co/spaces/${item.id}`;
      links.push({ type: "huggingface", url: itemUrl, canonicalKey: `hf:space:${item.id.toLowerCase()}` });
    } else if (item.type === "model") {
      links.push({ type: "huggingface", url: itemUrl, canonicalKey: `hf:model:${item.id.toLowerCase()}` });
    }
    const note = item.note?.text ? ` — ${item.note.text}` : "";
    lines.push(`- [${item.type ?? "item"}] **${item.title || item.id}** (${itemUrl})${note}`);
  }

  const owner = col.owner?.fullname || col.owner?.name;
  return {
    target: `hf:collection:${col.slug || slug}`,
    kind: "dataset",
    source: "huggingface",
    title: `Collection: ${col.title || slug}`,
    url,
    summary: col.description,
    authors: owner ? [owner] : [],
    updatedAt: col.lastUpdated,
    metrics: { upvotes: col.upvotes },
    tags: ["hf-collection"],
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections: [
      {
        heading: `Collection Items (${col.items?.length ?? 0})`,
        content: lines.join("\n") || "(Empty collection)",
      },
    ],
  };
}

async function inspectOpenReviewForum(forumId: string, maxChars: number): Promise<InspectionResult> {
  const token = process.env.OPENREVIEW_TOKEN?.trim();
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};

  let notes: OpenReviewNote[] = [];
  let peerReviewNote: string | undefined;

  try {
    const data = await fetchJson<{ notes?: OpenReviewNote[] }>(
      `https://api2.openreview.net/notes?forum=${encodeURIComponent(forumId)}&limit=50`,
      { headers, timeoutMs: 12_000 },
    );
    notes = data.notes ?? [];
  } catch (err) {
    // OpenReview gates unauthenticated /notes?forum= behind a challenge; fall back cleanly to open /notes/search
    const fallback = await fetchJson<{ notes?: OpenReviewNote[] }>(
      `https://api2.openreview.net/notes/search?term=${encodeURIComponent(forumId)}&limit=10`,
      { headers, timeoutMs: 12_000 },
    ).catch(() => ({ notes: [] as OpenReviewNote[] }));
    notes = (fallback.notes ?? []).filter((n) => n.forum === forumId || n.id === forumId);
    peerReviewNote = `OpenReview gated unauthenticated peer-review fetching (${err instanceof Error ? err.message : String(err)}). Set OPENREVIEW_TOKEN for API access to full peer reviews, or open https://openreview.net/forum?id=${forumId} in your browser.`;
  }

  const root =
    notes.find((n) => n.id === forumId) ??
    notes.find((n) => Boolean(n.content?.title?.value && n.content?.abstract?.value)) ??
    notes[0];
  if (!root) {
    throw new Error(
      peerReviewNote || `Could not load OpenReview forum ${forumId}`,
    );
  }

  const forumUrl = `https://openreview.net/forum?id=${forumId}`;
  const canonicalKeys = new Set<string>([`openreview:${forumId}`]);
  const links: ArtifactLink[] = [
    { type: "openreview", url: forumUrl, label: "OpenReview Forum", canonicalKey: `openreview:${forumId}` },
  ];

  const pdfPath = root.content?.pdf?.value;
  if (pdfPath) {
    links.push({
      type: "pdf",
      url: pdfPath.startsWith("http")
        ? pdfPath
        : `https://openreview.net${pdfPath.startsWith("/") ? "" : "/"}${pdfPath}`,
    });
  }

  const sections: Array<{ heading: string; content: string }> = [];
  if (root.content?.TLDR?.value) {
    sections.push({ heading: "TL;DR", content: root.content.TLDR.value });
  }
  const abstract = root.content?.abstract?.value ?? "";
  if (abstract) {
    const extracted = extractLinksAndKeysFromText(abstract);
    links.push(...extracted.links);
    for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
    sections.push({ heading: "Abstract", content: abstract });
  }

  const reviews: string[] = [];
  const rebuttals: string[] = [];
  for (const note of notes) {
    if (note.id === root.id) continue;
    const inv = (note.invitations ?? []).join(" ");
    const c = note.content;
    if (!c) continue;

    if (/Official_Review|Meta_Review|Decision/i.test(inv) || c.rating?.value !== undefined || c.weaknesses?.value) {
      const rating = c.rating?.value !== undefined ? `Rating: ${c.rating.value}` : null;
      const conf = c.confidence?.value !== undefined ? `Confidence: ${c.confidence.value}` : null;
      const header = [rating, conf].filter(Boolean).join(" | ");
      const bodyParts = [
        c.summary?.value ? `Summary: ${truncateText(c.summary.value, 350)}` : null,
        c.strengths?.value ? `Strengths: ${truncateText(c.strengths.value, 350)}` : null,
        c.weaknesses?.value ? `Weaknesses: ${truncateText(c.weaknesses.value, 450)}` : null,
        c.comment?.value ? truncateText(c.comment.value, 450) : null,
      ].filter(Boolean);
      if (bodyParts.length > 0) {
        reviews.push(`### Review${header ? ` (${header})` : ""}\n${bodyParts.join("\n")}`);
      }
    } else if (c.comment?.value) {
      const extracted = extractLinksAndKeysFromText(c.comment.value);
      links.push(...extracted.links);
      for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
      rebuttals.push(`- ${truncateText(c.comment.value, 450)}`);
    }
  }

  if (reviews.length > 0) {
    sections.push({
      heading: `Peer Reviews (${reviews.length})`,
      content: truncateText(reviews.join("\n\n"), maxChars),
    });
  }
  if (rebuttals.length > 0) {
    sections.push({
      heading: `Rebuttals & Discussion (${rebuttals.length})`,
      content: truncateText(rebuttals.slice(0, 6).join("\n"), Math.min(maxChars, 3000)),
    });
  }
  if (peerReviewNote && reviews.length === 0) {
    sections.push({
      heading: "Peer Reviews Note",
      content: peerReviewNote,
    });
  }

  const ts = root.pdate || root.cdate || root.mdate;
  return {
    target: `openreview:${forumId}`,
    kind: "paper",
    source: "openreview",
    title: root.content?.title?.value || `OpenReview ${forumId}`,
    url: forumUrl,
    summary: truncateText(root.content?.TLDR?.value || abstract, 400),
    authors: root.content?.authors?.value ?? [],
    publishedAt: ts ? new Date(ts).toISOString() : undefined,
    tags: [
      ...(root.content?.venue?.value ? [root.content.venue.value] : []),
      ...(root.content?.keywords?.value ?? []),
    ].slice(0, 8),
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections,
  };
}

async function inspectLessWrongPost(postId: string, maxChars: number): Promise<InspectionResult> {
  const gql = {
    query: `query($id: String!) {
      post(input: { selector: { _id: $id } }) {
        result {
          _id
          title
          slug
          pageUrl
          postedAt
          baseScore
          commentCount
          user { displayName }
          contents { html }
          tags { name }
        }
      }
    }`,
    variables: { id: postId },
  };
  const resp = await fetchJson<{
    data?: {
      post?: {
        result?: {
          _id: string;
          title?: string;
          pageUrl?: string;
          postedAt?: string;
          baseScore?: number;
          commentCount?: number;
          user?: { displayName?: string };
          contents?: { html?: string };
          tags?: Array<{ name?: string }>;
        };
      };
    };
  }>("https://www.lesswrong.com/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(gql),
    timeoutMs: 12_000,
  });

  const post = resp.data?.post?.result;
  if (!post) throw new Error(`Could not load LessWrong post ${postId}`);

  const url = post.pageUrl || `https://www.lesswrong.com/posts/${postId}`;
  const text = post.contents?.html ? stripHtml(post.contents.html) : "";
  const extracted = extractLinksAndKeysFromText(post.contents?.html ?? "");
  const canonicalKeys = new Set<string>([`lesswrong:${postId}`, ...extracted.canonicalKeys]);

  return {
    target: `lesswrong:${postId}`,
    kind: "discussion",
    source: "lesswrong",
    title: post.title || `LessWrong ${postId}`,
    url,
    summary: truncateText(text, 400),
    authors: post.user?.displayName ? [post.user.displayName] : [],
    publishedAt: post.postedAt,
    metrics: { points: post.baseScore, comments: post.commentCount },
    tags: (post.tags ?? []).map((t) => t.name).filter((n): n is string => Boolean(n)).slice(0, 8),
    links: dedupeLinks([{ type: "discussion", url, label: "LessWrong" }, ...extracted.links]),
    canonicalKeys: [...canonicalKeys],
    sections: [{ heading: "Post Content", content: truncateText(text, maxChars) }],
  };
}

async function inspectPypiPackage(pkgName: string, maxChars: number): Promise<InspectionResult> {
  const data = await fetchJson<{
    info?: {
      name?: string;
      version?: string;
      summary?: string;
      description?: string;
      author?: string;
      home_page?: string;
      project_url?: string;
      project_urls?: Record<string, string>;
      requires_python?: string;
      license?: string;
      keywords?: string;
    };
  }>(`https://pypi.org/pypi/${encodeURIComponent(pkgName)}/json`, { timeoutMs: 10_000 });

  const info = data.info;
  if (!info?.name) throw new Error(`Could not load PyPI package ${pkgName}`);

  const url = info.project_url || `https://pypi.org/project/${info.name}/`;
  const canonicalKeys = new Set<string>([`pypi:${info.name.toLowerCase()}`]);
  const links: ArtifactLink[] = [{ type: "other", url, label: `PyPI (${info.version ?? ""})` }];

  for (const [label, rawUrl] of Object.entries(info.project_urls ?? {})) {
    if (/^https?:\/\//i.test(rawUrl)) {
      const c = classifyUrl(rawUrl);
      links.push({ ...c.link, label });
      for (const k of c.canonicalKeys) canonicalKeys.add(k);
    }
  }
  if (info.home_page && /^https?:\/\//i.test(info.home_page)) {
    const c = classifyUrl(info.home_page);
    links.push(c.link);
    for (const k of c.canonicalKeys) canonicalKeys.add(k);
  }

  const desc = info.description || info.summary || "";
  const extracted = extractLinksAndKeysFromText(desc);
  links.push(...extracted.links);
  for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

  return {
    target: `pypi:${info.name}`,
    kind: "package",
    source: "packages",
    title: `PyPI: ${info.name} (${info.version ?? ""})`,
    url,
    summary: info.summary,
    authors: info.author ? [info.author] : [],
    tags: ["pypi", "python", ...(info.requires_python ? [`python ${info.requires_python}`] : [])],
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections: desc ? [{ heading: "Package Description / README", content: truncateText(desc, maxChars) }] : [],
    meta: {
      version: info.version,
      license: info.license?.trim() || undefined,
      installCommand: `pip install ${info.name}`,
    },
  };
}

async function inspectCrate(crateName: string, maxChars: number): Promise<InspectionResult> {
  const data = await fetchJson<{
    crate?: {
      id?: string;
      name?: string;
      description?: string | null;
      newest_version?: string;
      max_stable_version?: string | null;
      created_at?: string;
      updated_at?: string;
      downloads?: number;
      recent_downloads?: number;
      homepage?: string | null;
      repository?: string | null;
      documentation?: string | null;
      keywords?: string[];
      categories?: string[];
    };
    versions?: Array<{
      num?: string;
      license?: string | null;
      yanked?: boolean;
      rust_version?: string | null;
    }>;
  }>(`https://crates.io/api/v1/crates/${encodeURIComponent(crateName)}`, { timeoutMs: 8_000 });

  const crate = data.crate;
  if (!crate?.name) throw new Error(`Could not load crate ${crateName} from crates.io`);

  const activeVersion =
    data.versions?.find((v) => !v.yanked) ?? data.versions?.[0];
  const version = activeVersion?.num || crate.max_stable_version || crate.newest_version || "";
  const license = activeVersion?.license?.trim() || undefined;
  const crateUrl = `https://crates.io/crates/${crate.name}`;
  const canonicalKeys = new Set<string>([`crates:${crate.name.toLowerCase()}`]);
  const links: ArtifactLink[] = [
    { type: "other", url: crateUrl, label: version ? `crates.io (${version})` : "crates.io" },
  ];

  if (crate.repository && /^https?:\/\//i.test(crate.repository)) {
    const gh = normalizeGithubRepo(crate.repository);
    if (gh) {
      canonicalKeys.add(`github:${gh}`);
      links.push({
        type: "github",
        url: `https://github.com/${gh}`,
        label: "Upstream Repository",
        canonicalKey: `github:${gh}`,
      });
    } else {
      const c = classifyUrl(crate.repository);
      links.push({ ...c.link, label: "Upstream Repository" });
      for (const k of c.canonicalKeys) canonicalKeys.add(k);
    }
  }
  if (crate.homepage && /^https?:\/\//i.test(crate.homepage)) {
    const c = classifyUrl(crate.homepage);
    links.push({ ...c.link, label: "Homepage" });
    for (const k of c.canonicalKeys) canonicalKeys.add(k);
  }
  if (crate.documentation && /^https?:\/\//i.test(crate.documentation)) {
    links.push({ type: "other", url: crate.documentation, label: "Documentation" });
  }

  const sections: Array<{ heading: string; content: string }> = [];
  const metaLines = [
    crate.description ? `Description: ${crate.description.trim()}` : null,
    version ? `Latest version: \`${version}\`` : null,
    license ? `License: \`${license}\`` : null,
    crate.repository ? `Repository: ${crate.repository}` : null,
    crate.homepage ? `Homepage: ${crate.homepage}` : null,
    activeVersion?.rust_version ? `MSRV: \`${activeVersion.rust_version}\`` : null,
  ].filter(Boolean);
  sections.push({ heading: "Crate Metadata (crates.io API)", content: metaLines.join("\n") });

  if (version && maxChars > 1000) {
    let readmeHtml = await fetchText(
      `https://crates.io/api/v1/crates/${encodeURIComponent(crate.name)}/${encodeURIComponent(version)}/readme`,
      { headers: { accept: "text/html, text/plain;q=0.9" }, timeoutMs: 5_000 },
    ).catch(() => "");
    if (readmeHtml.trim().startsWith("{")) {
      try {
        const ptr = JSON.parse(readmeHtml) as { url?: string };
        if (ptr.url && /^https?:\/\//i.test(ptr.url)) {
          readmeHtml = await fetchText(ptr.url, {
            headers: { accept: "text/html, text/plain;q=0.9" },
            timeoutMs: 5_000,
          }).catch(() => "");
        }
      } catch {
        // leave as-is
      }
    }
    if (readmeHtml.trim().length > 40) {
      const text = stripHtml(readmeHtml);
      if (text.length > 40) {
        sections.push({ heading: "README", content: truncateText(text, maxChars) });
      }
    }
  }

  return {
    target: `crates:${crate.name}`,
    kind: "package",
    source: "packages",
    title: `crate: ${crate.name}${version ? ` (${version})` : ""}`,
    url: crateUrl,
    summary: crate.description ?? undefined,
    publishedAt: crate.created_at,
    updatedAt: crate.updated_at,
    metrics: {
      downloads: crate.downloads ?? crate.recent_downloads,
    },
    tags: ["rust", "crates.io", ...(crate.keywords ?? []).slice(0, 6)],
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections,
    meta: {
      version,
      license,
      repository: crate.repository ?? undefined,
      installCommand: `cargo add ${crate.name}`,
    },
  };
}

async function inspectNpmPackage(
  pkgName: string,
  maxChars: number,
  clean = true,
): Promise<InspectionResult> {
  const data = await fetchJson<{
    name?: string;
    description?: string;
    license?: string | { type?: string };
    readme?: string;
    homepage?: string;
    keywords?: string[];
    repository?: string | { url?: string };
    "dist-tags"?: { latest?: string };
    time?: { created?: string; modified?: string };
  }>(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}`, { timeoutMs: 8_000 });

  if (!data.name) throw new Error(`Could not load npm package ${pkgName}`);

  const version = data["dist-tags"]?.latest ?? "";
  const license =
    typeof data.license === "string" ? data.license : data.license?.type;
  const npmUrl = `https://www.npmjs.com/package/${data.name}`;
  const canonicalKeys = new Set<string>([`npm:${data.name.toLowerCase()}`]);
  const links: ArtifactLink[] = [
    { type: "other", url: npmUrl, label: version ? `npm (${version})` : "npm" },
  ];

  const rawRepo = typeof data.repository === "string" ? data.repository : data.repository?.url;
  const cleanedRepo = rawRepo?.replace(/^git\+/, "").replace(/\.git$/, "");
  if (cleanedRepo && /^https?:\/\//i.test(cleanedRepo)) {
    const gh = normalizeGithubRepo(cleanedRepo);
    if (gh) {
      canonicalKeys.add(`github:${gh}`);
      links.push({
        type: "github",
        url: `https://github.com/${gh}`,
        label: "Upstream Repository",
        canonicalKey: `github:${gh}`,
      });
    } else {
      const c = classifyUrl(cleanedRepo);
      links.push({ ...c.link, label: "Upstream Repository" });
      for (const k of c.canonicalKeys) canonicalKeys.add(k);
    }
  }
  if (data.homepage && /^https?:\/\//i.test(data.homepage)) {
    const c = classifyUrl(data.homepage);
    links.push({ ...c.link, label: "Homepage" });
    for (const k of c.canonicalKeys) canonicalKeys.add(k);
  }

  const sections: Array<{ heading: string; content: string }> = [];
  if (data.readme && data.readme.trim().length > 20) {
    const body = clean ? stripMarkdownBoilerplate(data.readme) : data.readme;
    sections.push({ heading: "README", content: truncateText(body, maxChars) });
  }

  return {
    target: `npm:${data.name}`,
    kind: "package",
    source: "packages",
    title: `npm: ${data.name}${version ? ` (${version})` : ""}`,
    url: npmUrl,
    summary: data.description,
    publishedAt: data.time?.created,
    updatedAt: data.time?.modified,
    tags: ["npm", ...(data.keywords ?? []).slice(0, 6)],
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections,
    meta: {
      version,
      license,
      repository: cleanedRepo,
      installCommand: `npm install ${data.name}`,
    },
  };
}

function buildGrepRegex(pattern: string): RegExp {
  const trimmed = pattern.trim();
  try {
    return new RegExp(trimmed, "i");
  } catch {
    return new RegExp(trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
}

/**
 * Extracts only matching markdown sections / paragraphs / code blocks from a long
 * document before truncation so key snippets deep in a 40KB README, model card,
 * or paper are never cut off by maxChars.
 */
export function extractMatchingBlocks(text: string, grep: string, maxChars: number): string {
  const re = buildGrepRegex(grep);
  // Split into logical blocks while keeping fenced code blocks intact
  const lines = text.split(/\r?\n/);
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;

  const flush = () => {
    const joined = current.join("\n").trim();
    if (joined) blocks.push(joined);
    current = [];
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (!inFence && (line.trim() === "" || /^#{1,6}\s+/.test(line))) {
      flush();
      if (line.trim() !== "") current.push(line);
    } else {
      current.push(line);
    }
  }
  flush();

  const picked = new Set<number>();
  for (let i = 0; i < blocks.length; i++) {
    if (re.test(blocks[i]!)) {
      // Include preceding heading if immediately above
      if (i > 0 && /^#{1,6}\s+/.test(blocks[i - 1]!)) {
        picked.add(i - 1);
      }
      picked.add(i);
      // Include immediately following code block or short continuation
      if (i + 1 < blocks.length && (/^```/.test(blocks[i + 1]!) || blocks[i + 1]!.length < 400)) {
        picked.add(i + 1);
      }
    }
  }

  if (picked.size === 0) {
    return `_No sections matched \`--grep "${grep}"\`. Showing leading excerpt:_\n\n${truncateText(text, Math.min(maxChars, 1500))}`;
  }

  const ordered = [...picked].sort((a, b) => a - b);
  const outParts: string[] = [];
  let lastIdx = -2;
  for (const idx of ordered) {
    if (lastIdx >= 0 && idx > lastIdx + 1) {
      outParts.push("…");
    }
    let block = blocks[idx]!;
    // If a matched block is a large Markdown table, keep header + separator + matching rows only
    if (block.length > 600 && block.includes("\n|")) {
      const tLines = block.split("\n");
      const isTable = tLines.filter((l) => l.trim().startsWith("|")).length >= 4;
      if (isTable) {
        const header = tLines.slice(0, 2);
        const matchedRows = tLines.slice(2).filter((l) => re.test(l));
        if (matchedRows.length > 0 && matchedRows.length < tLines.length - 2) {
          block = [...header, ...matchedRows.slice(0, 8)].join("\n");
        }
      }
    }
    if (block.length > maxChars) {
      const m = re.exec(block);
      if (m && m.index > Math.floor(maxChars * 0.6)) {
        const start = Math.max(0, m.index - Math.floor(maxChars * 0.35));
        const end = Math.min(block.length, start + maxChars - 4);
        block = `${start > 0 ? "…" : ""}${block.slice(start, end).trim()}${end < block.length ? "…" : ""}`;
      }
    }
    outParts.push(block);
    lastIdx = idx;
  }
  return truncateText(outParts.join("\n\n"), maxChars);
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function inspectZenodoRecord(recordId: string, maxChars: number): Promise<InspectionResult> {
  const rec = await fetchJson<{
    id?: number;
    doi?: string;
    created?: string;
    modified?: string;
    links?: { self_html?: string; html?: string };
    metadata?: {
      title?: string;
      description?: string;
      publication_date?: string;
      access_right?: string;
      license?: { id?: string; title?: string };
      resource_type?: { type?: string; title?: string };
      creators?: Array<{ name?: string }>;
      keywords?: string[];
      related_identifiers?: Array<{ identifier?: string; relation?: string }>;
    };
    files?: Array<{
      key?: string;
      size?: number;
      type?: string;
      links?: { self?: string };
    }>;
    stats?: { downloads?: number; views?: number };
  }>(`https://zenodo.org/api/records/${encodeURIComponent(recordId)}`, { timeoutMs: 8_000 });

  const meta = rec.metadata;
  if (!meta?.title) throw new Error(`Could not load Zenodo record ${recordId}`);

  const url = rec.links?.self_html || rec.links?.html || `https://zenodo.org/records/${recordId}`;
  const canonicalKeys = new Set<string>([`zenodo:${recordId}`]);
  const links: ArtifactLink[] = [{ type: "other", url, label: "Zenodo Record" }];

  const doi = rec.doi ? normalizeDoi(rec.doi) : undefined;
  if (doi) {
    canonicalKeys.add(`doi:${doi}`);
    links.push({ type: "doi", url: `https://doi.org/${doi}`, canonicalKey: `doi:${doi}` });
  }

  for (const rel of meta.related_identifiers ?? []) {
    if (rel.identifier && /^https?:\/\//i.test(rel.identifier)) {
      const ext = extractLinksAndKeysFromText(rel.identifier);
      links.push(...ext.links);
      for (const k of ext.canonicalKeys) canonicalKeys.add(k);
    }
  }

  const desc = meta.description ? stripHtml(meta.description) : "";
  if (desc) {
    const ext = extractLinksAndKeysFromText(desc);
    links.push(...ext.links);
    for (const k of ext.canonicalKeys) canonicalKeys.add(k);
  }

  const sections: Array<{ heading: string; content: string }> = [];
  if (Array.isArray(rec.files) && rec.files.length > 0) {
    const fileLines = rec.files.slice(0, 25).map((f) => {
      const sz = formatBytes(f.size);
      const dl = f.links?.self ? ` — ${f.links.self}` : "";
      return `- \`${f.key ?? "file"}\`${sz ? ` (${sz})` : ""}${dl}`;
    });
    sections.push({
      heading: `Files (${rec.files.length})`,
      content: fileLines.join("\n"),
    });
  }
  if (desc) {
    sections.push({ heading: "Description", content: truncateText(desc, maxChars) });
  }

  const resType = meta.resource_type?.type?.toLowerCase();
  const kind: InspectionResult["kind"] =
    resType === "software"
      ? "repo"
      : resType === "publication" || resType === "preprint"
        ? "paper"
        : "dataset";

  return {
    target: `zenodo:${recordId}`,
    kind,
    source: "datasets",
    title: meta.title,
    url,
    summary: truncateText(desc || meta.resource_type?.title || "Zenodo record", 400),
    authors: (meta.creators ?? []).map((c) => c.name).filter((n): n is string => Boolean(n)).slice(0, 8),
    publishedAt: meta.publication_date || rec.created,
    updatedAt: rec.modified,
    metrics: { downloads: rec.stats?.downloads },
    tags: [
      "zenodo",
      ...(meta.resource_type?.type ? [meta.resource_type.type] : []),
      ...(meta.keywords ?? []).slice(0, 6),
    ],
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections,
    meta: {
      doi,
      license: meta.license?.id || meta.license?.title || undefined,
      accessRight: meta.access_right,
    },
  };
}

async function inspectKaggleDataset(slug: string): Promise<InspectionResult> {
  const [owner, datasetName] = slug.split("/");
  if (!owner || !datasetName) throw new Error(`Invalid Kaggle dataset slug "${slug}"`);
  const list = await fetchJson<
    Array<{
      ref?: string;
      title?: string;
      titleNullable?: string;
      subtitle?: string;
      subtitleNullable?: string;
      url?: string;
      urlNullable?: string;
      creatorName?: string;
      creatorNameNullable?: string;
      licenseName?: string;
      licenseNameNullable?: string;
      downloadCount?: number;
      voteCount?: number;
      totalBytes?: number;
      lastUpdated?: string;
      tags?: Array<{ name?: string; nameNullable?: string }>;
    }>
  >(
    `https://www.kaggle.com/api/v1/datasets/list?search=${encodeURIComponent(datasetName)}&user=${encodeURIComponent(owner)}&page=1`,
    { timeoutMs: 8_000 },
  );

  const match =
    list.find((d) => d.ref?.toLowerCase() === slug.toLowerCase()) ?? list[0];
  if (!match) throw new Error(`Could not find Kaggle dataset ${slug}`);

  const url = match.url || match.urlNullable || `https://www.kaggle.com/datasets/${slug}`;
  const title = match.title || match.titleNullable || slug;
  const subtitle = match.subtitle || match.subtitleNullable || "";
  const creator = match.creatorName || match.creatorNameNullable || owner;
  const license = match.licenseName || match.licenseNameNullable;
  const sizeStr = formatBytes(match.totalBytes);

  const metaLines = [
    subtitle ? `Subtitle: ${subtitle}` : null,
    sizeStr ? `Dataset size: ${sizeStr}` : null,
    license ? `License: ${license}` : null,
    `Kaggle CLI: \`kaggle datasets download -d ${match.ref || slug}\``,
  ].filter(Boolean);

  return {
    target: `kaggle:${slug}`,
    kind: "dataset",
    source: "datasets",
    title: `Kaggle: ${title}`,
    url,
    summary: subtitle || undefined,
    authors: [creator],
    updatedAt: match.lastUpdated,
    metrics: {
      downloads: match.downloadCount,
      upvotes: match.voteCount,
    },
    tags: [
      "kaggle",
      ...(match.tags ?? [])
        .map((t) => t.name || t.nameNullable)
        .filter((n): n is string => Boolean(n))
        .slice(0, 8),
    ],
    links: [{ type: "other", url, label: "Kaggle Dataset" }],
    canonicalKeys: [`kaggle:${slug.toLowerCase()}`],
    sections: [{ heading: "Dataset Metadata (Kaggle API)", content: metaLines.join("\n") }],
    meta: {
      license,
      installCommand: `kaggle datasets download -d ${match.ref || slug}`,
    },
  };
}

const KNOWN_SCHEMELESS_HOSTS =
  /^(?:www\.|old\.|m\.)?(?:huggingface\.co|github\.com|arxiv\.org|crates\.io|npmjs\.com|pypi\.org|openreview\.net|lesswrong\.com|alignmentforum\.org|zenodo\.org|kaggle\.com|news\.ycombinator\.com|youtube\.com|youtu\.be|reddit\.com)\//i;

export async function inspectArtifact(
  target: string,
  options: {
    maxChars?: number;
    includeFullText?: boolean;
    path?: string;
    clean?: boolean;
    grep?: string;
  } = {},
): Promise<InspectionResult> {
  const rawTrimmed = target.trim();
  const trimmed = KNOWN_SCHEMELESS_HOSTS.test(rawTrimmed) ? `https://${rawTrimmed}` : rawTrimmed;
  const grep = options.grep?.trim() || undefined;
  const requestedMaxChars = Math.min(Math.max(options.maxChars ?? 8000, 1000), 25_000);
  // When --grep is active, fetch a much larger buffer before filtering so deep sections are searched
  const maxChars = grep ? Math.max(requestedMaxChars, 60_000) : requestedMaxChars;
  const includeFullText = options.includeFullText ?? false;
  const clean = options.clean ?? true;

  const finalize = (res: InspectionResult): InspectionResult => {
    if (!grep) return res;
    const filteredSections = res.sections.map((sec) => {
      // Always keep compact metadata / structure / file-listing sections intact
      if (sec.content.length <= 800 || /^(?:Top-level|Model Config|Crate Metadata|Dataset Metadata|Files)/i.test(sec.heading)) {
        return sec;
      }
      return {
        heading: `${sec.heading} (grep: "${grep}")`,
        content: extractMatchingBlocks(sec.content, grep, requestedMaxChars),
      };
    });
    return { ...res, sections: filteredSections };
  };

  // 1. Hacker News
  const hnMatch = trimmed.match(/^(?:hn:|https?:\/\/news\.ycombinator\.com\/item\?id=)(\d+)/i);
  if (hnMatch?.[1]) {
    return finalize(await inspectHackerNewsItem(hnMatch[1], maxChars));
  }

  // 1b. OpenReview forum (includes peer reviews & rebuttals!)
  const orMatch = trimmed.match(
    /^(?:openreview:|https?:\/\/(?:www\.)?openreview\.net\/forum\?id=)([A-Za-z0-9_-]+)/i,
  );
  if (orMatch?.[1]) {
    return finalize(await inspectOpenReviewForum(orMatch[1], maxChars));
  }

  // 1c. LessWrong / Alignment Forum post
  const lwMatch = trimmed.match(
    /^(?:lesswrong:|https?:\/\/(?:www\.)?(?:lesswrong\.com|alignmentforum\.org)\/posts\/)([A-Za-z0-9]+)/i,
  );
  if (lwMatch?.[1]) {
    return finalize(await inspectLessWrongPost(lwMatch[1], maxChars));
  }

  // 1d. PyPI package
  const pypiMatch = trimmed.match(
    /^(?:pypi:|https?:\/\/(?:www\.)?pypi\.org\/project\/)([A-Za-z0-9_.-]+)/i,
  );
  if (pypiMatch?.[1]) {
    return finalize(await inspectPypiPackage(pypiMatch[1], maxChars));
  }

  // 1e. Rust crate (crates.io)
  const crateMatch = trimmed.match(
    /^(?:crates:|crate:|https?:\/\/(?:www\.)?crates\.io\/crates\/)([A-Za-z0-9_-]+)/i,
  );
  if (crateMatch?.[1]) {
    return finalize(await inspectCrate(crateMatch[1], maxChars));
  }

  // 1f. npm package
  const npmMatch = trimmed.match(
    /^(?:npm:|https?:\/\/(?:www\.)?npmjs\.com\/package\/)(@[^/\s?#]+\/[^/\s?#]+|[^/\s?#]+)/i,
  );
  if (npmMatch?.[1]) {
    return finalize(await inspectNpmPackage(decodeURIComponent(npmMatch[1]), maxChars, clean));
  }

  // 1g. Zenodo record
  const zenodoMatch = trimmed.match(
    /^(?:zenodo:|https?:\/\/(?:www\.)?zenodo\.org\/records?\/)(\d+)/i,
  );
  if (zenodoMatch?.[1]) {
    return finalize(await inspectZenodoRecord(zenodoMatch[1], maxChars));
  }

  // 1h. Kaggle dataset
  const kaggleMatch = trimmed.match(
    /^(?:kaggle:|https?:\/\/(?:www\.)?kaggle\.com\/datasets\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i,
  );
  if (kaggleMatch?.[1]) {
    return finalize(await inspectKaggleDataset(kaggleMatch[1]));
  }

  // 1i. YouTube video (metadata, chapters, links + best-effort spoken transcript)
  const ytMatch =
    trimmed.match(/^youtube:([A-Za-z0-9_-]{11})$/i) ??
    trimmed.match(/^https?:\/\/(?:www\.|m\.)?youtube\.com\/watch\?[^#\s]*v=([A-Za-z0-9_-]{11})/i) ??
    trimmed.match(/^https?:\/\/(?:www\.)?youtu\.be\/([A-Za-z0-9_-]{11})/i) ??
    trimmed.match(/^https?:\/\/(?:www\.)?youtube\.com\/(?:live|shorts)\/([A-Za-z0-9_-]{11})/i);
  if (ytMatch?.[1]) {
    return finalize(await inspectYouTubeVideo(ytMatch[1], maxChars));
  }

  // 1j. Reddit thread
  const redditMatch =
    trimmed.match(/^reddit:([a-z0-9]+)$/i) ??
    trimmed.match(/^https?:\/\/(?:www\.|old\.|np\.)?reddit\.com\/(?:r\/[^/]+\/)?comments\/([a-z0-9]+)/i);
  if (redditMatch?.[1]) {
    return finalize(await inspectRedditThread(redditMatch[1], maxChars));
  }

  // 2a. GitHub Issue / Pull Request
  const ghIssuePrefix = trimmed.match(/^ghissue:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/i);
  if (ghIssuePrefix?.[1] && ghIssuePrefix[2]) {
    const slug = normalizeGithubRepo(ghIssuePrefix[1]);
    if (slug) return finalize(await inspectGithubIssue(slug, ghIssuePrefix[2], maxChars));
  }
  if (/^https?:\/\/(?:www\.)?github\.com\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const segs = u.pathname.split("/").filter(Boolean);
      const slug = segs[0] && segs[1] ? normalizeGithubRepo(`${segs[0]}/${segs[1]}`) : undefined;
      if (slug && (segs[2] === "issues" || segs[2] === "pull") && segs[3] && /^\d+$/.test(segs[3])) {
        return finalize(await inspectGithubIssue(slug, segs[3], maxChars));
      }
      if (slug) {
        let inlinePath = options.path;
        let inlineRef: string | undefined;
        if (!inlinePath && (segs[2] === "blob" || segs[2] === "tree") && segs[3] && segs.length > 4) {
          inlineRef = decodeURIComponent(segs[3]);
          inlinePath = segs
            .slice(4)
            .map((s) => decodeURIComponent(s))
            .join("/");
        }
        return finalize(await inspectGithubRepo(slug, maxChars, { path: inlinePath, ref: inlineRef, clean }));
      }
    } catch {
      // fall through
    }
  }

  // 2b. GitHub repo via `github:owner/repo[/path]`
  if (/^github:/i.test(trimmed)) {
    const slug = normalizeGithubRepo(trimmed);
    if (slug) {
      const prefixPathMatch = trimmed.match(/^github:[^/]+\/[^/]+\/(.+)$/i);
      const inlinePath = options.path || prefixPathMatch?.[1];
      return finalize(await inspectGithubRepo(slug, maxChars, { path: inlinePath, clean }));
    }
  }

  // 3. Hugging Face paper -> inspect as arXiv paper (which merges HF + arXiv + OpenAlex)
  const hfPaperMatch = trimmed.match(
    /^(?:hf:paper:|https?:\/\/(?:www\.)?huggingface\.co\/papers\/)(\d{4}\.\d{4,5})/i,
  );
  if (hfPaperMatch?.[1]) {
    return finalize(await inspectArxivPaper(hfPaperMatch[1].toLowerCase(), maxChars, includeFullText));
  }

  // 4. arXiv paper
  if (
    /^(?:arxiv:|https?:\/\/(?:www\.)?(?:export\.)?arxiv\.org\/)/i.test(trimmed) ||
    /^\d{4}\.\d{4,5}(?:v\d+)?$/.test(trimmed)
  ) {
    const arxivId = normalizeArxivId(trimmed);
    if (arxivId) return finalize(await inspectArxivPaper(arxivId, maxChars, includeFullText));
  }

  // 5. Hugging Face collection / model / dataset / space
  const hfColMatch = trimmed.match(
    /^(?:hf:collection:|https?:\/\/(?:www\.)?huggingface\.co\/collections\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i,
  );
  if (hfColMatch?.[1]) {
    return finalize(await inspectHuggingFaceCollection(hfColMatch[1]));
  }
  const hfPrefixed = trimmed.match(/^hf:(model|dataset|space):([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i);
  if (hfPrefixed?.[1] && hfPrefixed[2]) {
    return finalize(
      await inspectHuggingFaceEntity(
        hfPrefixed[1].toLowerCase() as "model" | "dataset" | "space",
        hfPrefixed[2],
        maxChars,
        clean,
      ),
    );
  }
  const hfEntityUrl = trimmed.match(
    /^https?:\/\/(?:www\.)?huggingface\.co\/(datasets|spaces)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i,
  );
  if (hfEntityUrl?.[1] && hfEntityUrl[2]) {
    const kind = hfEntityUrl[1].toLowerCase() === "datasets" ? "dataset" : "space";
    return finalize(await inspectHuggingFaceEntity(kind, hfEntityUrl[2], maxChars, clean));
  }
  const hfModelUrl = trimmed.match(
    /^https?:\/\/(?:www\.)?huggingface\.co\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i,
  );
  if (hfModelUrl?.[1]) {
    return finalize(await inspectHuggingFaceEntity("model", hfModelUrl[1], maxChars, clean));
  }

  // 6. Direct PDF URL
  if (/^https?:\/\/.*\.pdf(?:$|[?#])/i.test(trimmed)) {
    const pdfText = await extractPdfTextFromUrl(trimmed, maxChars);
    const extracted = extractLinksAndKeysFromText(pdfText.slice(0, 20_000));
    const classified = classifyUrl(trimmed);
    return finalize({
      target: trimmed,
      kind: "paper",
      source: "web",
      title: trimmed.split("/").pop() || "PDF Document",
      url: trimmed,
      summary: truncateText(pdfText, 350),
      links: dedupeLinks([classified.link, ...extracted.links]),
      canonicalKeys: [...new Set([...classified.canonicalKeys, ...extracted.canonicalKeys])],
      sections: [{ heading: "PDF Text Excerpt", content: pdfText }],
    });
  }

  // 7. Generic URL
  if (/^https?:\/\//i.test(trimmed)) {
    return finalize(await inspectGenericWebpage(trimmed, maxChars));
  }

  // 8. Bare owner/repo shorthand
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    const slug = normalizeGithubRepo(trimmed);
    if (slug) return finalize(await inspectGithubRepo(slug, maxChars, { path: options.path, clean }));
  }

  throw new Error(
    `Unsupported target "${trimmed}". Pass a URL or canonical ID (e.g., github:owner/repo, arxiv:2511.15755, hf:model:org/name, hn:12345).`,
  );
}
