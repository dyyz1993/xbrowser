/**
 * The xbrowser marketplaces as a source kind for the framework's plugin
 * installer.
 *
 * A source kind does one thing: bring the plugin's files into the staging
 * directory the installer hands it. Checking the files, the access gate,
 * moving them into place and recording them in the manifest are the
 * installer's, and are the same for this kind as for git, npm, url and local.
 *
 * The marketplace answers in two shapes — a tarball, or a gzipped JSON list
 * of `{ path, content }` files (base64) — and both are unpacked here.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, cpSync } from 'fs';
import { dirname, join } from 'path';
import { gunzipSync } from 'zlib';
import {
  PluginInvalidError,
  PluginNotFoundError,
  downloadToFile,
  extractTarGz,
  flattenPackageRoot,
  type AcquireContext,
  type AcquireResult,
} from '@dyyz1993/xcli-core';
import { getMarketplaceUrls } from '../../config.js';

/** What a marketplace lists for a plugin. */
export interface MarketplaceListing {
  slug: string;
  name: string;
  version: string;
  /** The marketplace the listing was found on: where the package comes from, and the install is counted */
  marketplace: string;
  /** the listing's review state; `approved` is what the access gate honours for medium risk */
  status?: string;
  [field: string]: unknown;
}

/** The source shape of this kind: `{ type: 'marketplace', slug }`. */
export interface MarketplaceSource {
  type: 'marketplace';
  /** the slug as asked for; for a shorthand `marketplace:<rest>` string, `<rest>` */
  value?: string;
  /** the listing's own slug, when it differs from the one asked for */
  slug?: string;
  [field: string]: unknown;
}

/** How long a listing looked up before an install stands for the install itself: a moment, not the life of the process. */
const LISTING_MEMORY_MS = 30_000;

interface Remembered {
  at: number;
  listing: Promise<MarketplaceListing>;
}

/**
 * The marketplaces as a source kind, with a short memory: a listing looked up
 * just before an install (`lookup`, on the marketplace-first path) is not
 * fetched again when the plugin is acquired a moment later.
 *
 * There may be several marketplaces. They are asked in order and the first
 * that has the plugin is the one it comes from; one that is down does not stop
 * the next from being asked.
 */
export class MarketplaceSourceKind {
  private readonly listings = new Map<string, Remembered>();

  /** `baseUrls` gives the marketplaces in lookup order; one address as a string is a list of one. */
  constructor(private readonly baseUrls: () => string[] | string = getMarketplaceUrls) {}

  /** The marketplaces, in lookup order. */
  private urls(): string[] {
    const given = this.baseUrls();
    return (Array.isArray(given) ? given : [given]).filter((url) => typeof url === 'string' && url);
  }

  /**
   * The listing of `slug`. Throws `PluginNotFoundError` — naming every
   * marketplace it asked — when none has it; an aborted `signal` throws its
   * reason as it is.
   */
  lookup(slug: string, options: { signal?: AbortSignal } = {}): Promise<MarketplaceListing> {
    return this.listing(slug, options.signal);
  }

  /** The source kind's handler: fill `context.stagingDir` with the plugin's files. */
  acquire = async (source: MarketplaceSource, context: AcquireContext): Promise<AcquireResult> => {
    // `value` is the slug as it was asked for (the key a lookup was cached under); `slug` the listing's own
    const slug = source.value ?? source.slug ?? '';
    const listing = await this.listing(slug, context.signal);
    // looked up for this install alone: the next install asks the marketplace again
    this.listings.delete(slug.trim());
    // the package comes from where the listing did; the first marketplace when the listing does not say
    const baseUrl = listing.marketplace || this.urls()[0];
    await this.unpack(baseUrl, listing.slug, context);

    if (!hasEntry(context.stagingDir)) {
      throw new PluginInvalidError(
        `Invalid marketplace plugin: no index.ts or index.js ("${listing.slug}") — nothing was installed; the published package is broken, not this install.`
      );
    }
    writeMarketplacePackageJson(listing, baseUrl, context.stagingDir);
    return {
      name: listing.slug,
      version: listing.version,
      resolved: { slug: listing.slug, version: listing.version, marketplace: baseUrl },
    };
  };

  /**
   * Count an install, as the marketplace asks its clients to — on the
   * marketplace the listing came from, the first one when the listing does not
   * say. Best effort.
   */
  trackInstall(listing: { slug: string; marketplace?: string }, fetchFn: typeof fetch = fetch): void {
    const baseUrl = listing.marketplace || this.urls()[0];
    fetchFn(`${baseUrl}/api/plugins/${listing.slug}/install`, { method: 'POST' }).catch(() => {});
  }

  private listing(slug: string, signal?: AbortSignal): Promise<MarketplaceListing> {
    const asked = slug.trim();
    if (!asked) {
      return Promise.reject(new PluginNotFoundError('Plugin "" not found on marketplace (no slug given)'));
    }
    const remembered = this.listings.get(asked);
    if (remembered && Date.now() - remembered.at < LISTING_MEMORY_MS) return remembered.listing;

    const listing = this.findListing(asked, signal).catch((error: unknown) => {
      this.listings.delete(asked);
      throw error;
    });
    this.listings.set(asked, { at: Date.now(), listing });
    return listing;
  }

  /**
   * Ask each marketplace in turn; the first that has the plugin is the one.
   * A marketplace that cannot be reached, or answers with something that is
   * not a listing, counts as not having it — and is named with the reason when
   * no marketplace has the plugin.
   */
  private async findListing(slug: string, signal?: AbortSignal): Promise<MarketplaceListing> {
    const answers: string[] = [];
    for (const baseUrl of this.urls()) {
      if (signal?.aborted) throw signal.reason;
      try {
        return await this.fetchListing(baseUrl, slug, signal);
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        answers.push(`${baseUrl}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const asked = answers.length ? ` (${answers.join('; ')})` : ' (no marketplace is configured)';
    throw new PluginNotFoundError(`Plugin "${slug}" not found on any marketplace${asked}`);
  }

  /** One marketplace's listing for `slug`. The message of what it throws is the short reason it has none. */
  private async fetchListing(baseUrl: string, slug: string, signal?: AbortSignal): Promise<MarketplaceListing> {
    const response = await fetch(`${baseUrl}/api/plugins/${slug}`, { signal });
    if (!response.ok) {
      throw new PluginNotFoundError(`HTTP ${response.status}`);
    }
    const detail = (await response.json()) as { success?: boolean; data?: Record<string, unknown> };
    if (detail.success === false || !detail.data) {
      throw new PluginNotFoundError('no listing in the answer');
    }
    const data = detail.data;
    return {
      ...data,
      slug: String(data.slug || slug),
      name: String(data.name || slug),
      version: String(data.version || '1.0.0'),
      marketplace: baseUrl,
      status: typeof data.status === 'string' ? data.status : undefined,
    };
  }

  /** Download the plugin's package and unpack it into `stagingDir`. */
  private async unpack(baseUrl: string, slug: string, context: AcquireContext): Promise<void> {
    const tarballUrl = `${baseUrl}/api/plugins/${slug}/tarball`;
    const response = await context.fetch(tarballUrl, { redirect: 'manual' });
    // A manual redirect has ok=false in the Fetch API. npm-backed market
    // entries use that response, while R2 can return the package inline.
    const redirect = [301, 302, 303, 307, 308].includes(response.status);
    if (!response.ok && !redirect) {
      throw new PluginNotFoundError(`Failed to get tarball for "${slug}" (HTTP ${response.status})`);
    }

    if (redirect) {
      const location = response.headers.get('location');
      if (!location || !URL.canParse(location, tarballUrl)) {
        throw new PluginInvalidError(`Marketplace returned a redirect without a valid location for "${slug}"`);
      }
      const target = new URL(location, tarballUrl);
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
        throw new PluginInvalidError(`Invalid package download URL for "${slug}"`);
      }
      const tarballPath = join(context.workDir, `${slug}.tar.gz`);
      await downloadToFile(target.href, tarballPath, { fetch: context.fetch, timeoutMs: context.timeoutMs });
      this.unpackDownload(readFileSync(tarballPath), slug, context);
      return;
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    this.unpackDownload(buffer, slug, context);
  }

  private unpackDownload(buffer: Buffer, slug: string, context: AcquireContext): void {
    const manifest = tryParseAsGzippedManifest(buffer);
    if (manifest) {
      extractManifestToDir(manifest, context.stagingDir);
      return;
    }

    const tarballPath = join(context.workDir, `${slug}.tar.gz`);
    writeFileSync(tarballPath, buffer);
    try {
      const extractDir = join(context.workDir, 'extracted');
      extractTarGz(tarballPath, extractDir);
      flattenPackageRoot(extractDir);
      cpSync(extractDir, context.stagingDir, { recursive: true, force: true });
    } catch {
      throw new PluginInvalidError(
        `Downloaded tarball for "${slug}" is neither a gzipped JSON manifest nor a valid tar.gz archive.`
      );
    }
  }
}

function hasEntry(dir: string): boolean {
  return existsSync(join(dir, 'index.ts')) || existsSync(join(dir, 'index.js'));
}

type ManifestFile = { path: string; content: string };

function isManifestArray(data: unknown): data is ManifestFile[] {
  return Array.isArray(data) && data.length > 0 &&
    data.every((file: unknown) => file !== null && typeof file === 'object' &&
      'path' in file && typeof file.path === 'string' &&
      'content' in file && typeof file.content === 'string');
}

function extractManifestToDir(manifest: ManifestFile[], targetDir: string): void {
  // Manifest paths are relative, portable file names within this plugin.
  for (const { path } of manifest) {
    const parts = path.split(/[\\/]/);
    if (parts.includes('..') || !parts[0] || /^[a-z]:/i.test(path) || path.includes('\0')) {
      throw new PluginInvalidError('Expected a relative file name in the marketplace package');
    }
  }
  if (existsSync(targetDir)) {
    rmSync(targetDir, { recursive: true, force: true });
  }
  mkdirSync(targetDir, { recursive: true });

  for (const file of manifest) {
    const filePath = join(targetDir, file.path);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, Buffer.from(file.content, 'base64'));
  }
}

function tryParseAsGzippedManifest(buffer: Buffer): ManifestFile[] | null {
  try {
    const gunzipped = gunzipSync(buffer);
    const parsed = JSON.parse(gunzipped.toString('utf-8'));
    if (isManifestArray(parsed)) return parsed;
  } catch {
    // not gzipped
  }

  try {
    const parsed = JSON.parse(buffer.toString('utf-8'));
    if (isManifestArray(parsed)) return parsed;
  } catch {
    // not json
  }

  return null;
}

/**
 * Write the package.json an installed marketplace plugin carries: the
 * listing's metadata under `xbrowser`, and `_marketplace` — the marker
 * `plugin list` knows an install that predates the manifest by.
 */
function writeMarketplacePackageJson(listing: MarketplaceListing, baseUrl: string, stagingDir: string): void {
  const xbrowser = {
    slug: listing.slug,
    name: listing.name,
    description: String(listing.description ?? ''),
    version: listing.version,
    author: String(listing.authorName ?? 'Unknown'),
    commands: (listing.commands as string[] | undefined) ?? [],
    tags: (listing.tags as string[] | undefined) ?? [],
    sites: (listing.siteUrls as string[] | undefined) ?? [],
  };
  const packageJson = {
    name: listing.slug,
    version: listing.version,
    description: String(listing.description ?? ''),
    author: String(listing.authorName ?? 'Unknown'),
    license: String(listing.license || 'UNLICENSED'),
    homepage: listing.homepageUrl || undefined,
    repository: listing.repositoryUrl ? { url: listing.repositoryUrl } : undefined,
    xbrowser,
    _marketplace: { slug: listing.slug, url: baseUrl },
  };

  const pkgPath = join(stagingDir, 'package.json');
  if (!existsSync(pkgPath)) {
    writeFileSync(pkgPath, JSON.stringify(packageJson, null, 2));
    return;
  }
  try {
    const existing = JSON.parse(readFileSync(pkgPath, 'utf-8')) as Record<string, unknown>;
    const merged = {
      ...existing,
      xbrowser: { ...(existing.xbrowser as object | undefined), ...xbrowser },
      _marketplace: packageJson._marketplace,
    };
    writeFileSync(pkgPath, JSON.stringify(merged, null, 2));
  } catch {
    writeFileSync(pkgPath, JSON.stringify(packageJson, null, 2));
  }
}
