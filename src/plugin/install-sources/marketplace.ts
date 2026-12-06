/**
 * The xbrowser marketplace as a source kind for the framework's plugin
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
import { getMarketplaceUrl } from '../../config.js';

/** What the marketplace lists for a plugin. */
export interface MarketplaceListing {
  slug: string;
  name: string;
  version: string;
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
 * The marketplace as a source kind, with a short memory: a listing looked up
 * just before an install (`lookup`, on the marketplace-first path) is not
 * fetched again when the plugin is acquired a moment later.
 */
export class MarketplaceSourceKind {
  private readonly listings = new Map<string, Remembered>();

  constructor(private readonly baseUrl: () => string = getMarketplaceUrl) {}

  /**
   * The listing of `slug`. Throws `PluginNotFoundError` when the marketplace
   * does not know it.
   */
  lookup(slug: string): Promise<MarketplaceListing> {
    return this.listing(slug);
  }

  /** The source kind's handler: fill `context.stagingDir` with the plugin's files. */
  acquire = async (source: MarketplaceSource, context: AcquireContext): Promise<AcquireResult> => {
    // `value` is the slug as it was asked for (the key a lookup was cached under); `slug` the listing's own
    const slug = source.value ?? source.slug ?? '';
    const listing = await this.listing(slug);
    // looked up for this install alone: the next install asks the marketplace again
    this.listings.delete(slug.trim());
    const baseUrl = this.baseUrl();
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

  /** Count an install, as the marketplace asks its clients to. Best effort. */
  trackInstall(slug: string, fetchFn: typeof fetch = fetch): void {
    fetchFn(`${this.baseUrl()}/api/plugins/${slug}/install`, { method: 'POST' }).catch(() => {});
  }

  private listing(slug: string): Promise<MarketplaceListing> {
    const asked = slug.trim();
    if (!asked) {
      return Promise.reject(new PluginNotFoundError('Plugin "" not found on marketplace (no slug given)'));
    }
    const remembered = this.listings.get(asked);
    if (remembered && Date.now() - remembered.at < LISTING_MEMORY_MS) return remembered.listing;

    const listing = this.fetchListing(asked).catch((error: unknown) => {
      this.listings.delete(asked);
      throw error;
    });
    this.listings.set(asked, { at: Date.now(), listing });
    return listing;
  }

  private async fetchListing(slug: string): Promise<MarketplaceListing> {
    const baseUrl = this.baseUrl();
    const response = await fetch(`${baseUrl}/api/plugins/${slug}`);
    if (!response.ok) {
      throw new PluginNotFoundError(`Plugin "${slug}" not found on marketplace (HTTP ${response.status})`);
    }
    const detail = (await response.json()) as { success?: boolean; data?: Record<string, unknown> };
    if (detail.success === false || !detail.data) {
      throw new PluginNotFoundError(`Failed to fetch plugin details for "${slug}"`);
    }
    const data = detail.data;
    return {
      ...data,
      slug: String(data.slug || slug),
      name: String(data.name || slug),
      version: String(data.version || '1.0.0'),
      status: typeof data.status === 'string' ? data.status : undefined,
    };
  }

  /** Download the plugin's package and unpack it into `stagingDir`. */
  private async unpack(baseUrl: string, slug: string, context: AcquireContext): Promise<void> {
    const tarballUrl = `${baseUrl}/api/plugins/${slug}/tarball`;
    const response = await context.fetch(tarballUrl, { redirect: 'manual' });
    if (!response.ok) {
      throw new PluginNotFoundError(`Failed to get tarball for "${slug}" (HTTP ${response.status})`);
    }

    // The marketplace redirects to the package: a tarball, or a gzipped file list
    const location = response.headers?.get('location') ?? null;
    if (location) {
      const tarballPath = join(context.workDir, `${slug}.tar.gz`);
      await downloadToFile(location, tarballPath, { fetch: context.fetch, timeoutMs: context.timeoutMs });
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
  return Array.isArray(data) && data.length > 0 && typeof data[0].path === 'string' && typeof data[0].content === 'string';
}

function extractManifestToDir(manifest: ManifestFile[], targetDir: string): void {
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
    license: String(listing.license ?? 'MIT'),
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
