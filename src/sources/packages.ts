import type {
  AdapterStatus,
  ArtifactLink,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { fetchJson, formatError, truncateText } from "../utils/http.js";
import { classifyUrl, dedupeLinks, normalizeGithubRepo } from "../utils/identifiers.js";
import { toLexicalQuery } from "../utils/query.js";

interface NpmSearchResponse {
  objects?: Array<{
    downloads?: { monthly?: number; weekly?: number };
    package: {
      name: string;
      version: string;
      description?: string;
      keywords?: string[];
      date?: string;
      links?: {
        npm?: string;
        homepage?: string;
        repository?: string;
      };
      publisher?: { username?: string };
    };
  }>;
}

interface CratesSearchResponse {
  crates?: Array<{
    id: string;
    name: string;
    description?: string | null;
    downloads?: number;
    recent_downloads?: number;
    updated_at?: string;
    created_at?: string;
    homepage?: string | null;
    repository?: string | null;
    newest_version?: string;
  }>;
}

interface PypiPackageResponse {
  info?: {
    name?: string;
    version?: string;
    summary?: string;
    author?: string;
    home_page?: string;
    project_url?: string;
    project_urls?: Record<string, string>;
    license?: string;
    requires_python?: string;
  };
}

function extractPypiCandidates(rawQuery: string): string[] {
  const stop = new Set([
    "python", "pip", "install", "package", "library", "crate", "rust", "npm",
    "official", "canonical", "repo", "repository", "github", "verify", "does",
    "exist", "standalone", "upstream", "license", "latest", "version", "for",
    "the", "and", "with", "from", "using",
  ]);
  const tokens = rawQuery
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .split(/[^a-z0-9_.-]+/)
    .map((t) => t.replace(/^[._-]+|[._-]+$/g, ""))
    .filter((t) => t.length >= 3 && t.length <= 40 && !stop.has(t) && /[a-z]/.test(t));
  return [...new Set(tokens)].slice(0, 2);
}

export class PackagesAdapter implements SourceAdapter {
  readonly id = "packages" as const;
  readonly name = "Package Registries (npm, crates.io & PyPI)";
  readonly description = "Reusable JavaScript/TypeScript, Rust, and Python packages with repository links";
  readonly domains = ["software", "general"] as const satisfies Array<"software" | "general">;

  async getStatus(): Promise<AdapterStatus> {
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: "npm registry + crates.io + PyPI JSON public APIs",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    const q = encodeURIComponent(toLexicalQuery(query.query, 4) || query.query.trim());
    const perRegistry = Math.max(2, Math.min(Math.ceil(query.limit / 2), 8));
    const warnings: string[] = [];
    const pypiCandidates = extractPypiCandidates(query.query);

    const [npmRes, cratesRes, ...pypiResults] = await Promise.allSettled([
      fetchJson<NpmSearchResponse>(
        `https://registry.npmjs.org/-/v1/search?text=${q}&size=${perRegistry}`,
        { timeoutMs: 6_000 },
      ),
      fetchJson<CratesSearchResponse>(
        `https://crates.io/api/v1/crates?q=${q}&per_page=${Math.min(perRegistry, 5)}`,
        { timeoutMs: 6_000 },
      ),
      ...pypiCandidates.map((pkg) =>
        fetchJson<PypiPackageResponse>(
          `https://pypi.org/pypi/${encodeURIComponent(pkg)}/json`,
          { timeoutMs: 3_500 },
        ),
      ),
    ]);

    const artifacts: ResearchArtifact[] = [];

    if (npmRes.status === "fulfilled") {
      for (const [idx, obj] of (npmRes.value.objects ?? []).entries()) {
        const pkg = obj.package;
        const npmUrl = pkg.links?.npm || `https://www.npmjs.com/package/${pkg.name}`;
        const canonicalKeys = new Set<string>([`npm:${pkg.name.toLowerCase()}`]);
        const links: ArtifactLink[] = [{ type: "other", url: npmUrl, label: `npm@${pkg.version}` }];

        if (pkg.links?.repository) {
          const gh = normalizeGithubRepo(pkg.links.repository);
          if (gh) {
            canonicalKeys.add(`github:${gh}`);
            links.push({
              type: "github",
              url: `https://github.com/${gh}`,
              canonicalKey: `github:${gh}`,
            });
          } else {
            const c = classifyUrl(pkg.links.repository);
            links.push(c.link);
            for (const k of c.canonicalKeys) canonicalKeys.add(k);
          }
        }
        if (pkg.links?.homepage && /^https?:\/\//i.test(pkg.links.homepage)) {
          const c = classifyUrl(pkg.links.homepage);
          links.push({ ...c.link, type: c.link.type === "other" ? "homepage" : c.link.type });
          for (const k of c.canonicalKeys) canonicalKeys.add(k);
        }

        artifacts.push({
          id: `npm:${pkg.name}`,
          kind: "package",
          source: "packages",
          title: `npm: ${pkg.name} (${pkg.version})`,
          url: npmUrl,
          summary: truncateText(pkg.description ?? "npm package", 450),
          authors: pkg.publisher?.username ? [pkg.publisher.username] : [],
          updatedAt: pkg.date,
          metrics: {
            downloads: obj.downloads?.monthly,
          },
          tags: ["npm", ...(pkg.keywords ?? []).slice(0, 6)],
          links: dedupeLinks(links),
          canonicalKeys: [...canonicalKeys],
          sourceRank: idx,
        });
      }
    } else {
      warnings.push(`npm: ${formatError(npmRes.reason)}`);
    }

    if (cratesRes.status === "fulfilled") {
      for (const [idx, crate] of (cratesRes.value.crates ?? []).entries()) {
        const crateUrl = `https://crates.io/crates/${crate.name}`;
        const canonicalKeys = new Set<string>([`crates:${crate.name.toLowerCase()}`]);
        const links: ArtifactLink[] = [
          { type: "other", url: crateUrl, label: `crate@${crate.newest_version ?? ""}` },
        ];

        if (crate.repository && /^https?:\/\//i.test(crate.repository)) {
          const gh = normalizeGithubRepo(crate.repository);
          if (gh) {
            canonicalKeys.add(`github:${gh}`);
            links.push({
              type: "github",
              url: `https://github.com/${gh}`,
              canonicalKey: `github:${gh}`,
            });
          } else {
            const c = classifyUrl(crate.repository);
            links.push(c.link);
            for (const k of c.canonicalKeys) canonicalKeys.add(k);
          }
        }
        if (crate.homepage && /^https?:\/\//i.test(crate.homepage)) {
          const c = classifyUrl(crate.homepage);
          links.push({ ...c.link, type: c.link.type === "other" ? "homepage" : c.link.type });
          for (const k of c.canonicalKeys) canonicalKeys.add(k);
        }

        artifacts.push({
          id: `crates:${crate.name}`,
          kind: "package",
          source: "packages",
          title: `crate: ${crate.name}${crate.newest_version ? ` (${crate.newest_version})` : ""}`,
          url: crateUrl,
          summary: truncateText(crate.description ?? "Rust crate", 450),
          authors: [],
          publishedAt: crate.created_at,
          updatedAt: crate.updated_at,
          metrics: {
            downloads: crate.recent_downloads ?? crate.downloads,
          },
          tags: ["rust", "crates.io"],
          links: dedupeLinks(links),
          canonicalKeys: [...canonicalKeys],
          sourceRank: idx + 1,
        });
      }
    } else {
      warnings.push(`crates.io: ${formatError(cratesRes.reason)}`);
    }

    for (const [idx, res] of pypiResults.entries()) {
      if (res.status !== "fulfilled") continue;
      const info = res.value?.info;
      if (!info?.name) continue;
      const pypiUrl = info.project_url || `https://pypi.org/project/${info.name}/`;
      const canonicalKeys = new Set<string>([`pypi:${info.name.toLowerCase()}`]);
      const links: ArtifactLink[] = [
        { type: "other", url: pypiUrl, label: `pypi@${info.version ?? ""}` },
      ];

      for (const [label, rawUrl] of Object.entries(info.project_urls ?? {})) {
        if (!/^https?:\/\//i.test(rawUrl)) continue;
        const gh = normalizeGithubRepo(rawUrl);
        if (gh) {
          canonicalKeys.add(`github:${gh}`);
          links.push({
            type: "github",
            url: `https://github.com/${gh}`,
            label,
            canonicalKey: `github:${gh}`,
          });
        } else {
          const c = classifyUrl(rawUrl);
          links.push({ ...c.link, label });
          for (const k of c.canonicalKeys) canonicalKeys.add(k);
        }
      }
      if (info.home_page && /^https?:\/\//i.test(info.home_page)) {
        const gh = normalizeGithubRepo(info.home_page);
        if (gh) {
          canonicalKeys.add(`github:${gh}`);
          links.push({ type: "github", url: `https://github.com/${gh}`, canonicalKey: `github:${gh}` });
        } else {
          const c = classifyUrl(info.home_page);
          links.push({ ...c.link, type: c.link.type === "other" ? "homepage" : c.link.type });
          for (const k of c.canonicalKeys) canonicalKeys.add(k);
        }
      }

      const summaryParts = [
        info.summary || "PyPI Python package",
        `Install: \`pip install ${info.name}\``,
        info.license ? `License: ${truncateText(info.license, 60)}` : null,
      ].filter(Boolean);

      artifacts.push({
        id: `pypi:${info.name}`,
        kind: "package",
        source: "packages",
        title: `PyPI: ${info.name}${info.version ? ` (${info.version})` : ""}`,
        url: pypiUrl,
        summary: truncateText(summaryParts.join(" · "), 450),
        authors: info.author ? [info.author] : [],
        metrics: {},
        tags: ["python", "pypi", ...(info.requires_python ? [`python ${info.requires_python}`] : [])],
        links: dedupeLinks(links),
        canonicalKeys: [...canonicalKeys],
        sourceRank: idx,
      });
    }

    return {
      source: this.id,
      artifacts,
      durationMs: Date.now() - started,
      warning: warnings.length > 0 ? `Packages partial warning (${warnings.join("; ")})` : undefined,
    };
  }
}
