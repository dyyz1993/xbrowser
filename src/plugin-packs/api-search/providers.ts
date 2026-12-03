/**
 * Sites of the `api-search` built-in plugin pack.
 *
 * Each site below is one of the former one-command plugins (maven, nuget, pypi …),
 * moved here unchanged in behaviour: same URLs, same result fields, same failure
 * messages. The port was verified command by command against golden fixtures
 * recorded from the old plugins (tests/plugin-packs/fixtures).
 *
 * One deliberate change: `maven search` used to crash on the live API — it read
 * the `p` field as an array, and Maven Central now returns the packaging type
 * there as a string. The port no longer reads it (the API carries no description).
 *
 * `pypi search` scrapes the PyPI search page; PyPI answers non-browser clients
 * with a challenge page, so it reports "no packages matched". Kept as it was —
 * making it work needs a browser, which is a different command.
 */
import { z } from 'zod/v4';
import { fail, ok } from '@dyyz1993/xcli-core';
import { defineListCommand, defineNameCommand, fetchJson, fetchText, searchParameters, type SiteSpec } from './engine.js';

const n = z.number;

// ── Maven Central ─────────────────────────────────────────────

const maven: SiteSpec = {
  name: 'maven',
  url: 'https://search.maven.org',
  description: 'Maven - Java 包搜索',
  commands: {
    search: defineListCommand({
      description: 'Search Maven Central artifacts',
      result: z.array(z.object({
        rank: n, groupId: z.string(), artifactId: z.string(), version: z.string(), description: z.string(), timestamp: z.string(), url: z.string(),
      })),
      requests: (p) => [{
        url: `https://search.maven.org/solrsearch/select?q=${encodeURIComponent(p.query)}&rows=${p.limit || 20}&wt=json`,
      }],
      rows: (bodies) => {
        const data = bodies[0] as { response?: { docs?: Record<string, unknown>[] } } | undefined;
        return data?.response?.docs ?? [];
      },
      map: (d, i) => ({
        rank: i + 1,
        groupId: String(d.g ?? ''),
        artifactId: String(d.a ?? ''),
        version: String(d.latestVersion ?? d.v ?? ''),
        // the API has no description text (the `p` field is the packaging type)
        description: '',
        timestamp: typeof d.timestamp === 'number' ? new Date(d.timestamp).toISOString().slice(0, 10) : '',
        url: `https://search.maven.org/artifact/${d.g ?? ''}/${d.a ?? ''}/`,
      }),
      empty: (query) => `No artifacts matched "${query}"`,
    }),
  },
};

// ── Packagist ─────────────────────────────────────────────────

const packagist: SiteSpec = {
  name: 'packagist',
  url: 'https://packagist.org',
  description: 'Packagist - PHP 包搜索',
  commands: {
    search: defineListCommand({
      description: 'Search Packagist packages',
      result: z.array(z.object({
        rank: n, name: z.string(), description: z.string(), downloads: n, favers: n, url: z.string(),
      })),
      requests: (p) => [{
        url: `https://packagist.org/search.json?q=${encodeURIComponent(p.query)}&per_page=${p.limit || 20}`,
      }],
      rows: (bodies) => (bodies[0] as { results?: Record<string, unknown>[] } | undefined)?.results ?? [],
      map: (r, i) => ({
        rank: i + 1,
        name: String(r.name ?? ''),
        description: String(r.description ?? ''),
        downloads: Number(r.downloads ?? 0),
        favers: Number(r.favers ?? 0),
        url: `https://packagist.org/packages/${r.name ?? ''}`,
      }),
      empty: (query) => `No packages matched "${query}"`,
    }),
  },
};

// ── RubyGems ──────────────────────────────────────────────────

const rubygems: SiteSpec = {
  name: 'rubygems',
  url: 'https://rubygems.org',
  description: 'RubyGems - Ruby 包搜索',
  commands: {
    search: defineListCommand({
      description: 'Search RubyGems packages',
      result: z.array(z.object({
        rank: n, name: z.string(), version: z.string(), description: z.string(), downloads: n, authors: z.string(), url: z.string(),
      })),
      requests: (p) => [{ url: `https://rubygems.org/api/v1/search.json?query=${encodeURIComponent(p.query)}` }],
      rows: (bodies) => (Array.isArray(bodies[0]) ? bodies[0] as Record<string, unknown>[] : []),
      map: (g, i) => ({
        rank: i + 1,
        name: String(g.name ?? ''),
        version: String(g.version ?? g.current_version ?? ''),
        description: String(g.description ?? g.info ?? ''),
        downloads: Number(g.downloads ?? 0),
        authors: String(g.authors ?? ''),
        url: `https://rubygems.org/gems/${g.name ?? ''}`,
      }),
      empty: (query) => `No gems matched "${query}"`,
    }),
  },
};

// ── NuGet ─────────────────────────────────────────────────────

const nuget: SiteSpec = {
  name: 'nuget',
  url: 'https://www.nuget.org',
  description: 'NuGet - .NET 包搜索',
  commands: {
    search: defineListCommand({
      description: 'Search NuGet packages',
      result: z.array(z.object({
        rank: n, id: z.string(), version: z.string(), description: z.string(), authors: z.string(), downloads: n, tags: z.string(), url: z.string(),
      })),
      requests: (p) => [{
        url: `https://azuresearch-usnc.nuget.org/query?q=${encodeURIComponent(p.query)}&prerelease=false&skip=0&take=${p.limit || 20}`,
      }],
      rows: (bodies) => (bodies[0] as { data?: Record<string, unknown>[] } | undefined)?.data ?? [],
      map: (pkg, i) => ({
        rank: i + 1,
        id: String(pkg.id ?? ''),
        version: String(pkg.version ?? ''),
        description: String(pkg.description ?? ''),
        authors: (pkg.authors as string[] | undefined ?? []).join(', '),
        downloads: Number(pkg.totalDownloads ?? 0),
        tags: (pkg.tags as string[] | undefined ?? []).join(', '),
        url: `https://www.nuget.org/packages/${pkg.id ?? ''}/`,
      }),
      empty: (query) => `No packages matched "${query}"`,
    }),
  },
};

// ── crates.io ─────────────────────────────────────────────────

const CRATES_HEADERS = { 'User-Agent': 'xbrowser/1.0' };

const crates: SiteSpec = {
  name: 'crates',
  url: 'https://crates.io',
  description: 'Crates.io Rust package search and info',
  commands: {
    search: defineListCommand({
      description: 'Search crates.io by keyword',
      queryLabel: 'Search keyword',
      result: z.array(z.object({
        rank: n, name: z.string(), version: z.string(), description: z.string(), downloads: n, recentDownloads: n, updated: z.string(), stars: n, url: z.string(),
      })),
      requests: (p) => [{
        url: `https://crates.io/api/v1/crates?q=${encodeURIComponent(p.query)}&per_page=${Math.min(p.limit || 20, 100)}`,
        headers: CRATES_HEADERS,
      }],
      rows: (bodies) => (bodies[0] as { crates?: Record<string, unknown>[] } | undefined)?.crates ?? [],
      map: (c, i) => ({
        rank: i + 1,
        name: String(c.name ?? ''),
        version: String(c.max_version ?? c.newest_version ?? ''),
        description: String(c.description ?? ''),
        downloads: Number(c.downloads ?? 0),
        recentDownloads: Number(c.recent_downloads ?? 0),
        updated: typeof c.updated_at === 'string' ? c.updated_at.slice(0, 10) : '',
        stars: Number(c.stars ?? 0),
        url: `https://crates.io/crates/${c.name ?? ''}`,
      }),
      empty: (query) => `No crates matched "${query}"`,
    }),
    crate: defineNameCommand({
      description: 'Get crates.io package details',
      result: z.object({
        name: z.string(), latestVersion: z.string(), description: z.string(), downloads: n, recentDownloads: n, stars: n, forks: n, issues: n,
        homepage: z.string(), repository: z.string(), documentation: z.string(), keywords: z.string(), categories: z.string(), created: z.string(),
      }),
      parameters: z.object({ name: z.string().describe('Crate name') }),
      handler: async (p) => {
        const data = await fetchJson(`https://crates.io/api/v1/crates/${encodeURIComponent(p.name)}`, { headers: CRATES_HEADERS });
        const cr = (data.crate as Record<string, unknown> | undefined) ?? {};
        if (!cr.name) return fail(`Crate "${p.name}" not found`);
        const ver = ((data.versions as Record<string, unknown>[] | undefined)?.[0] ?? {}) as Record<string, unknown>;
        const day = (v: unknown): string => (typeof v === 'string' ? v.slice(0, 10) : '');
        return ok({
          name: String(cr.name ?? p.name),
          latestVersion: String(cr.max_version ?? ver.num ?? ''),
          description: String(cr.description ?? ''),
          downloads: Number(cr.downloads ?? 0),
          recentDownloads: Number(cr.recent_downloads ?? 0),
          stars: Number(cr.stars ?? 0),
          forks: Number(cr.forks ?? 0),
          issues: Number(cr.issues ?? 0),
          homepage: String(cr.homepage ?? ''),
          repository: String(cr.repository ?? ''),
          documentation: String(cr.documentation ?? ''),
          keywords: ((cr.keywords as string[] | undefined) ?? []).join(', '),
          categories: ((cr.categories as string[] | undefined) ?? []).join(', '),
          created: day(cr.created_at),
          updated: day(cr.updated_at),
        });
      },
    }),
  },
};

// ── Semantic Scholar ──────────────────────────────────────────

const semanticscholar: SiteSpec = {
  name: 'semanticscholar',
  url: 'https://www.semanticscholar.org',
  description: 'Semantic Scholar - 学术论文搜索引擎',
  commands: {
    search: defineListCommand({
      description: 'Search Semantic Scholar papers',
      result: z.array(z.object({
        rank: n, paperId: z.string(), title: z.string(), year: n, authors: z.string(), citationCount: n, url: z.string(),
      })),
      requests: (p) => [{
        url: `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(p.query)}&limit=${p.limit || 20}&fields=title,authors,year,externalIds,citationCount,openAccessPdf`,
      }],
      rows: (bodies) => (bodies[0] as { data?: Record<string, unknown>[] } | undefined)?.data ?? [],
      map: (paper, i) => ({
        rank: i + 1,
        paperId: String(paper.paperId ?? ''),
        title: String(paper.title ?? ''),
        // the old handler gave '' for a missing year; kept so output is identical
        year: (paper.year ?? '') as never,
        authors: ((paper.authors as Array<{ name?: string }> | undefined) ?? []).slice(0, 3).map((a) => a.name).join(', '),
        citationCount: Number(paper.citationCount ?? 0),
        url: (paper.externalIds as { DOI?: string } | undefined)?.DOI
          ? `https://doi.org/${(paper.externalIds as { DOI?: string }).DOI}`
          : `https://www.semanticscholar.org/paper/${paper.paperId ?? ''}`,
      }),
      empty: (query) => `No papers matched "${query}"`,
    }),
  },
};

// ── PubMed (two chained requests: ids, then summaries) ────────

const pubmed: SiteSpec = {
  name: 'pubmed',
  url: 'https://pubmed.ncbi.nlm.nih.gov',
  description: 'PubMed - 生物医学文献搜索',
  commands: {
    search: {
      description: 'Search PubMed articles',
      result: z.array(z.object({
        rank: n, pmid: z.string(), title: z.string(), authors: z.string(), journal: z.string(), pubDate: z.string(), doi: z.string(), url: z.string(),
      })),
      parameters: z.object({
        query: z.string().describe('Search query, e.g. "machine learning cancer"'),
        limit: z.coerce.number().optional().default(20).describe('Max results (1-100)'),
      }),
      handler: async (p) => {
        const limit = Number(p.limit) || 20;
        const query = encodeURIComponent(String(p.query));
        const search = await fetchJson(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${query}&retmax=${Math.min(limit, 100)}&retmode=json`);
        const ids: string[] = ((search as { esearchresult?: { idlist?: string[] } }).esearchresult?.idlist) ?? [];
        if (ids.length === 0) return fail(`No articles matched "${p.query}"`);
        const summary = await fetchJson<Record<string, Record<string, Record<string, unknown>>>>(
          `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${ids.join(',')}&retmode=json`,
        );
        return ok(ids.slice(0, limit).map((id, i) => {
          const result = summary.result?.[id] ?? {};
          return {
            rank: i + 1,
            pmid: id,
            title: String(result.title ?? ''),
            authors: ((result.authors as Array<{ name?: string }> | undefined) ?? []).slice(0, 3).map((a) => a.name).join(', '),
            journal: String(result.fulljournalname ?? result.source ?? ''),
            pubDate: String(result.pubdate ?? ''),
            doi: String(result.elocationid ?? ''),
            url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
          };
        }));
      },
    },
  },
};

// ── Stack Overflow ────────────────────────────────────────────

const stackoverflow: SiteSpec = {
  name: 'stackoverflow',
  url: 'https://stackoverflow.com',
  description: 'Stack Overflow - 技术问答搜索',
  commands: {
    search: defineListCommand({
      description: 'Search Stack Overflow questions',
      result: z.array(z.object({
        rank: n, title: z.string(), score: n, answerCount: n, viewCount: n, tags: z.string(), owner: z.string(), isAnswered: z.boolean(),
        acceptedAnswerId: z.number().nullable(), created: z.string(), url: z.string(),
      })),
      requests: (p) => [{
        url: `https://api.stackexchange.com/2.3/search?order=desc&sort=relevance&intitle=${encodeURIComponent(p.query)}&site=stackoverflow&pagesize=${p.limit || 20}`,
      }],
      rows: (bodies) => (bodies[0] as { items?: Record<string, unknown>[] } | undefined)?.items ?? [],
      map: (q, i) => ({
        rank: i + 1,
        title: String(q.title ?? ''),
        score: Number(q.score ?? 0),
        answerCount: Number(q.answer_count ?? 0),
        viewCount: Number(q.view_count ?? 0),
        tags: ((q.tags as string[] | undefined) ?? []).join(', '),
        owner: String((q.owner as { display_name?: string } | undefined)?.display_name ?? ''),
        isAnswered: q.is_answered === true,
        acceptedAnswerId: typeof q.accepted_answer_id === 'number' ? q.accepted_answer_id : null,
        created: new Date(Number(q.creation_date) * 1000).toISOString().slice(0, 10),
        url: String(q.link ?? ''),
      }),
      empty: (query) => `No questions matched "${query}"`,
    }),
  },
};

// ── PyPI (search page scraped as HTML; JSON APIs for details and stats) ──

const pypi: SiteSpec = {
  name: 'pypi',
  url: 'https://pypi.org',
  description: 'PyPI package search and info',
  commands: {
    search: {
      description: 'Search PyPI packages by keyword',
      result: z.array(z.object({ rank: n, name: z.string(), version: z.string(), description: z.string(), url: z.string() })),
      parameters: searchParameters('Search keyword'),
      handler: async (p) => {
        const html = await fetchText(`https://pypi.org/search/?q=${encodeURIComponent(String(p.query))}&page=1`);
        const names = [...html.matchAll(/<span class="package-snippet__name">([^<]+)<\/span>/g)].map((m) => m[1]);
        const descs = [...html.matchAll(/<p class="package-snippet__description">([^<]*)<\/p>/g)].map((m) => m[1]);
        const versions = [...html.matchAll(/<span class="package-snippet__version">([^<]+)<\/span>/g)].map((m) => m[1]);
        const results: Array<{ rank: number; name: string; version: string; description: string; url: string }> = [];
        for (let i = 0; i < Math.min(names.length, Number(p.limit) || 20); i++) {
          results.push({
            rank: i + 1,
            name: names[i] ?? '',
            version: versions[i] ?? '',
            description: (descs[i] ?? '').trim(),
            url: `https://pypi.org/project/${names[i] ?? ''}/`,
          });
        }
        if (results.length === 0) return fail(`No packages matched "${p.query}"`);
        return ok(results);
      },
    },
    package: defineNameCommand({
      description: 'Get PyPI package details',
      result: z.object({
        name: z.string(), version: z.string(), summary: z.string(), description: z.string(), author: z.string(), authorEmail: z.string(), license: z.string(), homePage: z.string(),
        projectUrls: z.string(), requiresPython: z.string(), requiresDist: z.string(), classifiers: z.string(), downloads: n, releases: n,
      }),
      parameters: z.object({ name: z.string().describe('Package name') }),
      handler: async (p) => {
        const data = await fetchJson(`https://pypi.org/pypi/${encodeURIComponent(p.name)}/json`);
        const message = data.message as unknown;
        if (typeof message === 'string' && message.includes('Not Found')) return fail(`Package "${p.name}" not found`);
        const info = (data.info as Record<string, unknown> | undefined) ?? {};
        const description = (info.description as string | undefined) ?? '';
        const projectUrls = info.project_urls as Record<string, string> | undefined;
        return ok({
          name: String(info.name ?? p.name),
          version: String(info.version ?? ''),
          summary: String(info.summary ?? ''),
          description: description.slice(0, 500) + (description.length > 500 ? '...' : ''),
          author: String(info.author ?? ''),
          authorEmail: String(info.author_email ?? ''),
          license: String(info.license ?? ''),
          homePage: String(info.home_page ?? ''),
          projectUrls: projectUrls ? Object.entries(projectUrls).map(([k, v]) => `${k}: ${v}`).join('\n') : '',
          requiresPython: String(info.requires_python ?? ''),
          requiresDist: ((info.requires_dist as string[] | undefined) ?? []).join(', '),
          classifiers: ((info.classifiers as string[] | undefined) ?? []).slice(0, 10).join(', '),
          downloads: (info.downloads as Record<string, number> | undefined)?.last_month ?? 0,
          releases: Object.keys((data.releases as Record<string, unknown> | undefined) ?? {}).length,
        });
      },
    }),
    downloads: defineNameCommand({
      description: 'Get PyPI package download stats',
      result: z.object({ package: z.string(), lastDay: n, lastWeek: n, lastMonth: n }),
      parameters: z.object({ name: z.string().describe('Package name') }),
      handler: async (p) => {
        const data = await fetchJson(`https://pypistats.org/api/packages/${p.name.toLowerCase()}/recent`);
        if (data.error) return fail(`Error: ${String(data.error)}`);
        const stats = (data.data as Record<string, number> | undefined) ?? {};
        return ok({ package: p.name, lastDay: stats.last_day ?? 0, lastWeek: stats.last_week ?? 0, lastMonth: stats.last_month ?? 0 });
      },
    }),
  },
};

export const API_SEARCH_SITES: SiteSpec[] = [maven, packagist, rubygems, nuget, crates, semanticscholar, pubmed, stackoverflow, pypi];
