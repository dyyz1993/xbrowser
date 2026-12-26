/**
 * Plugin discovery — the one implementation behind `xbrowser plugin search|info`
 * and the MCP tools plugin_search / plugin_info / plugin_list.
 *
 * Rules, each learned from a measured defect (2026-12-03, master 1.39.0):
 *  - A locally installed plugin must not hide its marketplace / npm listing. The
 *    old search deduped by name with "local first", so on a machine that has
 *    doubao installed, `plugin search doubao` never showed the marketplace entry
 *    and there was no way to see the remote version.
 *  - npm's search endpoint answers a query with loosely related packages
 *    ("zhihu" → douyin, steam, pexels). Results are filtered by query tokens.
 *  - Search must not probe the login state of installed sites: that was ~10s of
 *    a 14s search, and the result was never printed.
 *  - A failing source is reported in `errors`, never swallowed.
 *  - Every marketplace that is configured is asked. A plugin several of them
 *    have is one entry with a source for each; a failing one is reported by its
 *    address and costs the others nothing.
 */
import { PluginInstaller } from './installer.js';
import { listBuiltinPacks } from './builtin-packs.js';
import { NPMSearcher } from './npm-search.js';
import type { NPMPluginSearchResult, SearchOptions } from './types.js';
import { NPM_REGISTRY_URL, getMarketplaceUrls, isOfficialMarketplace, resolveNpmPackageWithFallback } from '../config.js';
import { ensureProxyFetch } from '../utils/proxy-fetch.js';

/** `builtin` = a pack that ships inside the package (dist/plugin-packs); it counts as available, like `local` */
export type DiscoverySource = 'local' | 'builtin' | 'marketplace' | 'npm';

export const DISCOVERY_SOURCES: DiscoverySource[] = ['local', 'marketplace', 'npm'];

/** One listing of a plugin on one source */
export interface DiscoverySourceEntry {
  source: DiscoverySource;
  version?: string;
  url?: string;
  /** marketplace only */
  downloads?: number;
  /** marketplace review state (approved / pending / …) */
  status?: string;
  /** marketplace only: the marketplace the listing is on */
  marketplace?: string;
}

/** One plugin, with every listing found for it */
export interface DiscoveryEntry {
  /** normalized key: scope and `xbrowser-plugin-` prefix stripped, lowercase */
  key: string;
  name: string;
  /** npm package name when an npm listing exists */
  packageName?: string;
  /** marketplace slug when a marketplace listing exists */
  slug?: string;
  description?: string;
  author?: string;
  tags?: string[];
  sites?: string[];
  commands?: string[];
  license?: string;
  /** an installed plugin matches this key */
  installed: boolean;
  /** every listing, in order local → marketplace (each one, in lookup order) → npm */
  sources: DiscoverySourceEntry[];
  /** newest version among remote listings */
  latest?: string;
  /** the installed version is older than `latest` */
  updateAvailable?: boolean;
  /** flat field for consumers that want one answer: local when installed, else marketplace, else npm */
  source: DiscoverySource;
  /** version on `source` */
  version?: string;
  /** marketplace downloads (flat, for compatibility with the old `plugin info` shape) */
  downloads?: number;
}

export interface DiscoveryError {
  source: DiscoverySource;
  /** marketplace only: the marketplace that failed */
  marketplace?: string;
  message: string;
}

export interface DiscoveryReport {
  entries: DiscoveryEntry[];
  errors: DiscoveryError[];
}

export interface DiscoverOptions extends SearchOptions {
  /** sources to query; default: all three */
  sources?: DiscoverySource[];
}

const MARKETPLACE_TIMEOUT_MS = 8000;
/** npm answers loosely; over-fetch, then filter, then cut to `limit` */
const NPM_OVERFETCH = 4;
/** the keywords every xbrowser plugin carries — useless as tags */
const GENERIC_KEYWORDS = new Set(['xbrowser', 'xbrowser-plugin', 'xbrowser-cli']);
const SOURCE_PRIORITY: DiscoverySource[] = ['marketplace', 'npm', 'local'];

/**
 * Normalize a plugin name for matching: strip scope and the `xbrowser-plugin-`
 * prefix, lowercase. `@xbrowser/p500px`, `xbrowser-plugin-p500px` and `p500px`
 * all become `p500px`.
 */
export function pluginKey(name: string): string {
  return name
    .replace(/^@[^/]+\//, '')
    .replace(/^xbrowser-plugin-/, '')
    .toLowerCase();
}

/** 0 = exact, 1 = prefix, 2 = substring, -1 = no match */
function matchRank(key: string, query: string): number {
  if (!query) return 0;
  if (key === query) return 0;
  if (key.startsWith(query) || query.startsWith(key)) return 1;
  if (key.includes(query) || query.includes(key)) return 2;
  return -1;
}

/**
 * Compare two semver-ish versions. Returns null when either is not
 * `major.minor.patch` so callers skip the comparison instead of guessing.
 */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa.numeric[i] !== pb.numeric[i]) return pa.numeric[i] - pb.numeric[i];
  }
  // a release outranks any of its prereleases
  if (!pa.pre.length && pb.pre.length) return 1;
  if (pa.pre.length && !pb.pre.length) return -1;
  const n = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < n; i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x) ? Number(x) : NaN;
    const yn = /^\d+$/.test(y) ? Number(y) : NaN;
    if (!Number.isNaN(xn) && !Number.isNaN(yn)) {
      if (xn !== yn) return xn - yn;
      continue;
    }
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function parseVersion(v: string): { numeric: number[]; pre: string[] } | null {
  const m = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v ?? '');
  if (!m) return null;
  return { numeric: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] };
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

function strList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.map(String).filter((s) => s.trim());
  return out.length ? out : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** npm keywords minus the ones every plugin carries; undefined when nothing is left */
function npmTags(keywords: unknown): string[] | undefined {
  const tags = strList(keywords)?.filter((k) => !GENERIC_KEYWORDS.has(k.toLowerCase()));
  return tags?.length ? tags : undefined;
}

function firstDefined<T>(...values: Array<T | undefined>): T | undefined {
  for (const v of values) if (v !== undefined) return v;
  return undefined;
}

// ── one listing, before merging ───────────────────────────

interface Listing {
  key: string;
  source: DiscoverySource;
  /** marketplace slug (marketplace) or package name (npm) */
  name: string;
  version?: string;
  url?: string;
  downloads?: number;
  status?: string;
  description?: string;
  author?: string;
  tags?: string[];
  sites?: string[];
  commands?: string[];
  license?: string;
  /** npm only, for ordering */
  popularity?: number;
  /** marketplace only: the marketplace the listing is on */
  marketplace?: string;
}

// ── local ─────────────────────────────────────────────────

/** Installed plugins as listings. Reads package.json only — no plugin code is loaded, no login is probed. */
async function listLocal(): Promise<Listing[]> {
  let installed;
  try {
    installed = await new PluginInstaller().list();
  } catch {
    return [];
  }
  const out: Listing[] = [];
  for (const p of installed ?? []) {
    const name = str(p?.name);
    if (!name) continue;
    const m = p.metadata;
    const listing: Listing = {
      key: pluginKey(name),
      source: p.source === 'builtin' ? 'builtin' : 'local',
      name,
      version: str(m?.version),
      description: str(m?.description),
      author: str(m?.author),
      commands: strList(m?.commands),
      sites: strList(m?.sites),
      tags: strList(m?.tags),
      license: str(m?.license),
    };
    out.push(listing);
    if (p.source === 'builtin') {
      // a pack registers several sites; each is what people search for (`maven`)
      const packSites = listBuiltinPacks().find((pack) => pack.name === name)?.sites ?? [];
      for (const site of packSites) {
        out.push({
          ...listing,
          key: pluginKey(site.name),
          name: site.name,
          description: site.description || listing.description,
          commands: site.commands.length ? site.commands : listing.commands,
        });
      }
    }
  }
  return out;
}

async function searchLocal(query: string, limit: number): Promise<Listing[]> {
  if (!query) return [];
  return (await listLocal())
    .map((hit) => ({ hit, rank: matchRank(hit.key, query) }))
    .filter((h) => h.rank >= 0)
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map((h) => h.hit);
}

// ── marketplace ───────────────────────────────────────────

interface MarketplaceItem {
  slug?: string;
  name?: string;
  description?: string;
  version?: string;
  authorName?: string;
  downloadCount?: number;
  tags?: string[];
  siteUrls?: string[];
  commands?: string[];
  status?: string;
  license?: string;
}

async function fetchJson(url: string, timeoutMs: number, what: string): Promise<unknown> {
  let resp: Response;
  try {
    resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`${what} unreachable (${e instanceof Error ? e.message : String(e)})`);
  }
  if (!resp.ok) throw new Error(`${what} returned HTTP ${resp.status}`);
  try {
    return await resp.json();
  } catch {
    throw new Error(`${what} returned non-JSON`);
  }
}

/** A thrown "HTTP 404" from `what` — i.e. the thing simply does not exist there */
function isNotFound(e: unknown, what: string): boolean {
  return e instanceof Error && e.message === `${what} returned HTTP 404`;
}

function fromMarketplaceItem(item: MarketplaceItem, baseUrl: string): Listing | null {
  const slug = str(item.slug) ?? str(item.name);
  if (!slug) return null;
  return {
    key: pluginKey(slug),
    source: 'marketplace',
    marketplace: baseUrl,
    name: str(item.name) ?? slug,
    version: str(item.version),
    url: `${baseUrl}/plugins/${pluginKey(slug)}`,
    downloads: num(item.downloadCount),
    status: str(item.status),
    description: str(item.description),
    author: str(item.authorName),
    commands: strList(item.commands),
    sites: strList(item.siteUrls),
    tags: strList(item.tags),
    license: str(item.license),
  };
}

/** One marketplace's answer to a search. A failure says which marketplace it was. */
async function searchMarketplace(baseUrl: string, options: SearchOptions): Promise<Listing[]> {
  const params = new URLSearchParams();
  if (options.query) params.set('search', options.query);
  if (options.tag) params.set('tag', options.tag);
  if (options.site) params.set('site', options.site);
  params.set('limit', String(options.limit ?? 20));
  // Unique URL per request. The marketplace caches `/api/plugins` responses at
  // the edge with `s-maxage=60`; without this, a contaminated answer (see
  // `marketplaceDetail`) could stick to the stable URL there too.
  params.set('_', String(Date.now()));
  const body = (await fetchJson(
    `${baseUrl}/api/plugins?${params.toString()}`,
    MARKETPLACE_TIMEOUT_MS,
    baseUrl,
  )) as { data?: { items?: MarketplaceItem[] } };
  return (body?.data?.items ?? [])
    .map((item) => fromMarketplaceItem(item, baseUrl))
    .filter((item): item is Listing => item !== null);
}

/**
 * One plugin by slug, on one marketplace. This is the reliable marketplace
 * lookup: its cache key is the slug.
 *
 * The search endpoint cannot be trusted for that (2026-12-03 实测): the
 * marketplace's API cache keys `/api/plugins` on page/limit/sort/category/tag
 * only and drops `search` (xbrowser-marketplace
 * src/server/middleware/api-cache.ts, CACHEABLE_PARAMS). Every search with the
 * same limit shares one entry for 60s, so `search=zhihu` was answered with
 * `juejin`'s result. `discoverPlugins` therefore looks a name up here as well,
 * and keeps only search hits that actually match the query.
 */
async function marketplaceDetail(baseUrl: string, slug: string): Promise<Listing | null> {
  let body: { success?: boolean; data?: MarketplaceItem | null };
  try {
    body = (await fetchJson(
      `${baseUrl}/api/plugins/${encodeURIComponent(slug)}`,
      MARKETPLACE_TIMEOUT_MS,
      baseUrl,
    )) as typeof body;
  } catch (e) {
    if (isNotFound(e, baseUrl)) return null;
    throw e;
  }
  if (!body?.success || !body.data) return null;
  return fromMarketplaceItem(body.data, baseUrl);
}

// ── npm ───────────────────────────────────────────────────

function tokens(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** Keep a package only when its name/keywords — or failing that its description — contains every query token */
function npmIsRelevant(result: NPMPluginSearchResult, query: string): 'name' | 'description' | null {
  const want = tokens(query);
  if (!want.length) return 'name';
  const name = `${result.name} ${(result.keywords ?? []).join(' ')}`.toLowerCase();
  if (want.every((t) => name.includes(t))) return 'name';
  const description = (result.description ?? '').toLowerCase();
  if (want.every((t) => description.includes(t))) return 'description';
  return null;
}

async function searchNpm(options: SearchOptions): Promise<Listing[]> {
  const limit = options.limit ?? 20;
  const raw = await NPMSearcher.search({ ...options, limit: limit * NPM_OVERFETCH });
  const hits: Array<Listing & { relevance: 'name' | 'description' }> = [];
  for (const r of raw) {
    const relevance = npmIsRelevant(r, options.query ?? '');
    if (!relevance) continue;
    hits.push({
      key: pluginKey(r.name),
      source: 'npm',
      name: r.name,
      version: str(r.version),
      url: `https://www.npmjs.com/package/${r.name}`,
      description: str(r.description),
      author: typeof r.author === 'string' ? r.author : str(r.author?.name),
      tags: npmTags(r.keywords),
      popularity: r.popularity,
      relevance,
    });
  }
  hits.sort((a, b) => {
    if (a.relevance !== b.relevance) return a.relevance === 'name' ? -1 : 1;
    return (b.popularity ?? 0) - (a.popularity ?? 0);
  });
  // `@xbrowser/x` and `xbrowser-plugin-x` are one plugin published twice: keep one per key
  const seen = new Set<string>();
  return hits.filter((h) => {
    if (seen.has(h.key)) return false;
    seen.add(h.key);
    return true;
  }).slice(0, limit);
}

async function npmDetail(slug: string): Promise<Listing | null> {
  const packageName = await resolveNpmPackageWithFallback(slug);
  const body = (await fetchJson(
    `${NPM_REGISTRY_URL}/${encodeURIComponent(packageName)}`,
    MARKETPLACE_TIMEOUT_MS,
    'npm',
  )) as { 'dist-tags'?: Record<string, string>; versions?: Record<string, Record<string, unknown>> };
  const latest = body?.['dist-tags']?.latest;
  const pkg = latest && body?.versions?.[latest];
  if (!latest || !pkg) return null;
  return {
    key: pluginKey(packageName),
    source: 'npm',
    name: str(pkg.name) ?? packageName,
    version: latest,
    url: `https://www.npmjs.com/package/${packageName}`,
    description: str(pkg.description),
    author: typeof pkg.author === 'string' ? pkg.author : str((pkg.author as { name?: string } | undefined)?.name),
    tags: npmTags(pkg.keywords),
    license: typeof pkg.license === 'string' ? pkg.license : undefined,
  };
}

// ── merge ─────────────────────────────────────────────────

/** Merge listings into one entry per plugin. `listings` must be ordered local → marketplace → npm. */
function mergeListings(listings: Listing[]): DiscoveryEntry {
  // a built-in pack is available like an installed plugin
  const local = listings.find((l) => l.source === 'local' || l.source === 'builtin');
  const market = listings.find((l) => l.source === 'marketplace');
  const npm = listings.find((l) => l.source === 'npm');

  let latest: string | undefined;
  for (const l of listings) {
    if (l.source === 'local' || l.source === 'builtin' || !l.version) continue;
    if (!latest || (compareVersions(l.version, latest) ?? 0) > 0) latest = l.version;
  }
  const updateAvailable = !!local?.version && !!latest && (compareVersions(latest, local.version) ?? 0) > 0;

  // curated metadata wins: marketplace → npm → local. Of several marketplaces, the first in lookup order.
  const byPriority = [...listings].sort(
    (a, b) => SOURCE_PRIORITY.indexOf(a.source) - SOURCE_PRIORITY.indexOf(b.source),
  );
  const primary = local ?? market ?? npm ?? listings[0];
  return {
    key: listings[0].key,
    name: byPriority[0].name,
    packageName: npm?.name,
    slug: market?.key,
    description: firstDefined(...byPriority.map((l) => l.description)),
    author: firstDefined(...byPriority.map((l) => l.author)),
    tags: firstDefined(...byPriority.map((l) => l.tags)),
    sites: firstDefined(...byPriority.map((l) => l.sites)),
    commands: firstDefined(...byPriority.map((l) => l.commands)),
    license: firstDefined(...byPriority.map((l) => l.license)),
    installed: !!local,
    sources: listings.map((l) => ({
      source: l.source,
      ...(l.marketplace ? { marketplace: l.marketplace } : {}),
      ...(l.version ? { version: l.version } : {}),
      ...(l.url ? { url: l.url } : {}),
      ...(l.downloads !== undefined ? { downloads: l.downloads } : {}),
      ...(l.status ? { status: l.status } : {}),
    })),
    latest,
    ...(updateAvailable ? { updateAvailable: true } : {}),
    source: primary.source,
    version: primary.version,
    ...(market?.downloads !== undefined ? { downloads: market.downloads } : {}),
  };
}

/** A failed source in `errors`. A marketplace's failure names the marketplace. */
function recordFailure(errors: DiscoveryError[], source: DiscoverySource, reason: unknown, marketplace?: string): void {
  errors.push({
    source,
    ...(marketplace ? { marketplace } : {}),
    message: reason instanceof Error ? reason.message : String(reason),
  });
}

function settle<T>(s: PromiseSettledResult<T[]>, source: DiscoverySource, errors: DiscoveryError[]): T[] {
  if (s.status === 'fulfilled') return s.value;
  recordFailure(errors, source, s.reason);
  return [];
}

function settleOne<T>(s: PromiseSettledResult<T | null>, source: DiscoverySource, errors: DiscoveryError[]): T | null {
  if (s.status === 'fulfilled') return s.value;
  recordFailure(errors, source, s.reason);
  return null;
}

/**
 * One marketplace's settled detail lookup: the listing when it has the plugin.
 * A 404 is "not there", not a failure; anything else is the marketplace's own
 * line in `errors`.
 */
function settledDetail(s: PromiseSettledResult<Listing | null>, baseUrl: string, errors: DiscoveryError[]): Listing | null {
  if (s.status === 'fulfilled') return s.value;
  if (!isNotFound(s.reason, baseUrl)) recordFailure(errors, 'marketplace', s.reason, baseUrl);
  return null;
}

/** 0–2 by key (see matchRank), 3 when only a description/command mentions the query, -1 = drop */
function entryRank(listings: Listing[], query: string): number {
  const rank = matchRank(listings[0].key, query);
  if (rank >= 0 || !query) return rank;
  const haystack = listings
    .flatMap((l) => [l.description ?? '', ...(l.commands ?? []), ...(l.tags ?? []), ...(l.sites ?? [])])
    .join(' ')
    .toLowerCase();
  return tokens(query).every((t) => haystack.includes(t)) ? 3 : -1;
}

/**
 * One marketplace's answers to a search: its hits and its failures, which it
 * hands back rather than throws. The direct lookup is a booster, not a second
 * opinion: its failure is only reported when the search did not already report one.
 */
async function askMarketplace(
  baseUrl: string,
  search: SearchOptions,
  slugLike: string,
): Promise<{ hits: Listing[]; errors: DiscoveryError[] }> {
  const errors: DiscoveryError[] = [];
  const [searched, looked] = await Promise.allSettled([
    searchMarketplace(baseUrl, search),
    slugLike ? marketplaceDetail(baseUrl, slugLike) : Promise.resolve(null as Listing | null),
  ]);
  let hits: Listing[] = [];
  if (searched.status === 'fulfilled') hits = searched.value;
  else recordFailure(errors, 'marketplace', searched.reason, baseUrl);
  const exact = settledDetail(looked, baseUrl, searched.status === 'rejected' ? [] : errors);
  if (exact && !hits.some((l) => l.key === exact.key)) hits.push(exact);
  return { hits, errors };
}

/** Search every source in parallel and merge by plugin key */
export async function discoverPlugins(options: DiscoverOptions = {}): Promise<DiscoveryReport> {
  await ensureProxyFetch();
  const query = pluginKey(options.query ?? '');
  const limit = Math.max(1, options.limit ?? 20);
  const wanted = new Set(options.sources ?? DISCOVERY_SOURCES);
  const search: SearchOptions = { ...options, query, limit };
  const errors: DiscoveryError[] = [];

  // A name is also looked up directly, on each marketplace: the search cache
  // cannot be trusted (see marketplaceDetail). Only a bare slug is worth asking for.
  const slugLike = /^[a-z0-9][a-z0-9-]*$/.test(query) ? query : '';
  const marketplaces = wanted.has('marketplace') ? getMarketplaceUrls() : [];
  const [localSettled, npmSettled, ...asked] = await Promise.allSettled([
    wanted.has('local') ? searchLocal(query, limit) : Promise.resolve([] as Listing[]),
    wanted.has('npm') ? searchNpm(search) : Promise.resolve([] as Listing[]),
    ...marketplaces.map((baseUrl) => askMarketplace(baseUrl, search, slugLike)),
  ]);

  // The failures in a readable order: each marketplace's (in lookup order), then local's, then npm's
  const marketHits: Listing[] = [];
  asked.forEach((answer, index) => {
    // `askMarketplace` does not throw; a rejection here is a bug, reported like any other failure
    if (answer.status === 'fulfilled') {
      marketHits.push(...answer.value.hits);
      errors.push(...answer.value.errors);
    } else {
      recordFailure(errors, 'marketplace', answer.reason, marketplaces[index]);
    }
  });
  const localHits = settle(localSettled, 'local', errors);
  const npmHits = settle(npmSettled, 'npm', errors);
  const groups = [localHits, marketHits, npmHits];

  // group by key; listings end up ordered local → marketplace(s) → npm
  const byKey = new Map<string, Listing[]>();
  for (const listings of groups) {
    for (const l of listings) {
      const group = byKey.get(l.key);
      if (group) group.push(l);
      else byKey.set(l.key, [l]);
    }
  }

  const ranked = [...byKey.values()]
    .map((listings) => ({ listings, rank: entryRank(listings, query) }))
    .filter((r) => r.rank >= 0);
  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    // inside a rank: installed or curated listings first, then by key
    const weight = (r: typeof a): number => (r.listings.some((l) => l.source !== 'npm') ? 0 : 1);
    if (weight(a) !== weight(b)) return weight(a) - weight(b);
    return a.listings[0].key < b.listings[0].key ? -1 : 1;
  });
  return { entries: ranked.slice(0, limit).map((r) => mergeListings(r.listings)), errors };
}

/** Everything known about one plugin, by name or slug — asked of every marketplace */
export async function describePlugin(slug: string): Promise<{ entry: DiscoveryEntry | null; errors: DiscoveryError[] }> {
  await ensureProxyFetch();
  const key = pluginKey(slug.trim());
  const errors: DiscoveryError[] = [];
  const marketplaces = getMarketplaceUrls();

  const [localSettled, npmSettled, ...asked] = await Promise.allSettled([
    listLocal().then((all) => all.find((l) => l.key === key) ?? null),
    npmDetail(key),
    ...marketplaces.map((baseUrl) => marketplaceDetail(baseUrl, key)),
  ]);
  const marketListings = asked
    .map((answer, index) => settledDetail(answer, marketplaces[index], errors))
    .filter((listing): listing is Listing => listing !== null);
  // each marketplace's failure first, in lookup order, then local's and npm's
  const local = settleOne(localSettled, 'local', errors);
  const npm = settleOne(npmSettled, 'npm', errors);
  if (!local && marketListings.length === 0 && !npm) return { entry: null, errors };

  return { entry: mergeListings([local, ...marketListings, npm].filter((l): l is Listing => l !== null)), errors };
}

/** Installed plugins only — no network, no login probing */
export async function listInstalledPlugins(): Promise<DiscoveryEntry[]> {
  return (await listLocal()).map((l) => mergeListings([l]));
}

// ── rendering (shared by the CLI route and the builtin command) ──

function installHint(entry: DiscoveryEntry): string | undefined {
  if (entry.slug) return `xbrowser plugin install ${entry.key} --from-marketplace`;
  if (entry.packageName) return `xbrowser plugin install ${entry.packageName} --source npm`;
  return undefined;
}

/** The host of a marketplace address, as a person reads it; the address itself when it does not parse. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** ` (third-party <host>)` for a listing that is not on an official marketplace, nothing for one that is. */
function thirdPartyNote(marketplace: string | undefined): string {
  if (!marketplace || isOfficialMarketplace(marketplace)) return '';
  return ` (third-party ${hostOf(marketplace)})`;
}

/** How a source is named in a line of text: a third-party marketplace by its host, so that it is not taken for the official one. */
function sourceName(source: DiscoverySourceEntry): string {
  if (source.source === 'local') return 'installed';
  if (source.source === 'marketplace' && thirdPartyNote(source.marketplace)) {
    return `third-party marketplace ${hostOf(source.marketplace ?? '')}`;
  }
  return source.source;
}

export function formatSearchText(report: DiscoveryReport, query: string): string {
  if (!report.entries.length) {
    const lines = ['No plugins found.'];
    for (const e of report.errors) lines.push(`Warning: ${e.source}: ${e.message}`);
    return `${lines.join('\n')}\n`;
  }
  const lines = [`Found ${report.entries.length} plugin(s)${query ? ` for "${query}"` : ''}:\n`];
  report.entries.forEach((entry, idx) => {
    const sources = entry.sources
      .map((s) => `${sourceName(s)}${s.version ? ` v${s.version}` : ''}`)
      .join(' · ');
    lines.push(`  ${idx + 1}. ${entry.name} [${sources}]`);
    if (entry.updateAvailable) {
      lines.push(`     update available: v${entry.sources.find((s) => s.source === 'local')?.version} → v${entry.latest}`);
    }
    if (entry.description) lines.push(`     ${entry.description}`);
    const meta = [
      entry.author ? `Author: ${entry.author}` : '',
      entry.downloads !== undefined ? `Downloads: ${entry.downloads}` : '',
      entry.tags?.length ? `Tags: ${entry.tags.slice(0, 6).join(', ')}` : '',
    ].filter(Boolean);
    if (meta.length) lines.push(`     ${meta.join(' · ')}`);
    if (entry.commands?.length) {
      lines.push(`     Commands: ${entry.commands.slice(0, 12).join(', ')}${entry.commands.length > 12 ? ' …' : ''}`);
    }
    const hint = installHint(entry);
    if (hint) lines.push(`     Install: ${hint}`);
    lines.push('');
  });
  for (const e of report.errors) lines.push(`Warning: ${e.source}: ${e.message}`);
  return `${lines.join('\n')}\n`;
}

export function formatInfoText(entry: DiscoveryEntry): string {
  const local = entry.sources.find((s) => s.source === 'local');
  const npm = entry.sources.find((s) => s.source === 'npm');
  const lines = [`Name: ${entry.name}${entry.slug ? ` (slug: ${entry.slug})` : ''}`, `Key: ${entry.key}`];
  if (entry.description) lines.push(`Description: ${entry.description}`);
  if (entry.author) lines.push(`Author: ${entry.author}`);
  if (local?.version) lines.push(`Installed: v${local.version}`);
  // one block per marketplace that has the plugin, in lookup order
  for (const market of entry.sources.filter((s) => s.source === 'marketplace')) {
    const parts = [`v${market.version ?? '?'}`];
    if (market.status) parts.push(market.status);
    if (market.downloads !== undefined) parts.push(`${market.downloads} downloads`);
    lines.push(`Marketplace${thirdPartyNote(market.marketplace)}: ${parts.join(' · ')}`);
    if (market.url) lines.push(`  ${market.url}`);
  }
  if (npm) lines.push(`npm: ${entry.packageName ?? entry.name} v${npm.version ?? '?'}`);
  if (entry.updateAvailable && local?.version) lines.push(`Update available: v${local.version} → v${entry.latest}`);
  if (entry.tags?.length) lines.push(`Tags: ${entry.tags.join(', ')}`);
  if (entry.sites?.length) lines.push(`Sites: ${entry.sites.join(', ')}`);
  if (entry.license) lines.push(`License: ${entry.license}`);
  if (entry.commands?.length) lines.push(`Commands: ${entry.commands.join(', ')}`);
  const hint = installHint(entry);
  if (hint && !local) lines.push(`Install: ${hint}`);
  return `${lines.join('\n')}\n`;
}
