import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";

export interface UrlCheckResult {
  url: string;
  status: number;
  ok: boolean;
  err?: string;
}

export interface FileAuditSummary {
  file: string;
  words: number;
  totalUrls: number;
  verifiedOk: number;
  broken404: number;
  blockedOther: number;
  brokenUrls: Array<{ url: string; status: number }>;
  verifiedRepos: number;
  verifiedPapers: number;
  verifiedDatasetsModels: number;
  fresh2526Papers: number;
}

function extractUrls(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s)<>\]"`]+/g) ?? [];
  return [...new Set(matches.map((u) => u.replace(/[.,;:!?]+$/, "")))];
}

async function checkUrl(url: string): Promise<UrlCheckResult> {
  try {
    // crates.io serves an Ember SPA whose HTML route returns 404 to non-browser UAs;
    // verify crates via the official JSON API instead.
    const crateMatch = url.match(/^https?:\/\/crates\.io\/crates\/([A-Za-z0-9_-]+)/i);
    const targetUrl = crateMatch ? `https://crates.io/api/v1/crates/${crateMatch[1]}` : url;
    const res = await fetch(targetUrl, {
      method: "GET",
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 research-mcp-eval/0.1" },
      signal: AbortSignal.timeout(8000),
    });
    return { url, status: res.status, ok: res.status >= 200 && res.status < 400 };
  } catch (err) {
    return {
      url,
      status: 0,
      ok: false,
      err: err instanceof Error ? err.message : String(err),
    };
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outPath = outIdx !== -1 ? args[outIdx + 1] : undefined;
  const files = args.filter((a, i) => a !== "--out" && (outIdx === -1 || i !== outIdx + 1));

  if (files.length === 0) {
    console.error("Usage: tsx evals/verify-urls.ts <file1.md> [file2.md ...] [--out audit.json]");
    process.exit(1);
  }

  const perFile = new Map<string, { text: string; urls: string[] }>();
  const allUrls = new Set<string>();

  for (const file of files) {
    const text = await readFile(file, "utf8");
    const urls = extractUrls(text);
    for (const u of urls) allUrls.add(u);
    perFile.set(file, { text, urls });
  }

  const urlList = [...allUrls];
  const urlStatus: Record<string, UrlCheckResult> = {};
  for (let i = 0; i < urlList.length; i += 15) {
    const batch = urlList.slice(i, i + 15);
    const settled = await Promise.all(batch.map(checkUrl));
    for (const r of settled) urlStatus[r.url] = r;
  }

  const summaries: FileAuditSummary[] = [];
  for (const [file, { text, urls }] of perFile.entries()) {
    const verified = urls.filter((u) => urlStatus[u]?.ok);
    const broken = urls.filter((u) => {
      const s = urlStatus[u];
      return s && !s.ok && (s.status === 404 || s.status === 410 || s.status === 0);
    });
    const blocked = urls.filter((u) => {
      const s = urlStatus[u];
      return s && !s.ok && s.status !== 404 && s.status !== 410 && s.status !== 0;
    });

    const verifiedRepos = verified.filter((u) =>
      /^https?:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+/i.test(u),
    );
    const verifiedPapers = verified.filter((u) =>
      /arxiv\.org\/|huggingface\.co\/papers\/|openreview\.net\/|doi\.org\/|biorxiv\.org\/|nature\.com\/|aclanthology\.org\//i.test(
        u,
      ),
    );
    const verifiedDatasetsModels = verified.filter(
      (u) =>
        /huggingface\.co\/(?:datasets|spaces)\/|kaggle\.com\/datasets\/|zenodo\.org\/|huggingface\.co\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/i.test(
          u,
        ) && !/huggingface\.co\/papers\//i.test(u),
    );
    const fresh2526Papers = verified.filter((u) =>
      /(?:arxiv\.org\/(?:abs|pdf|html)\/|huggingface\.co\/papers\/)(?:25|26)\d{2}\./i.test(u),
    );

    summaries.push({
      file: basename(file),
      words: text.trim().split(/\s+/).length,
      totalUrls: urls.length,
      verifiedOk: verified.length,
      broken404: broken.length,
      blockedOther: blocked.length,
      brokenUrls: broken.map((u) => ({ url: u, status: urlStatus[u]?.status ?? 0 })),
      verifiedRepos: verifiedRepos.length,
      verifiedPapers: verifiedPapers.length,
      verifiedDatasetsModels: verifiedDatasetsModels.length,
      fresh2526Papers: fresh2526Papers.length,
    });
  }

  console.log(JSON.stringify(summaries, null, 2));
  if (outPath) {
    await writeFile(outPath, JSON.stringify({ summaries, urlStatus }, null, 2), "utf8");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
