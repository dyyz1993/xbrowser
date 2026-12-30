/**
 * Updating the plugins that were installed from a marketplace.
 *
 * Two doors into it:
 *  - `runUpdate` is `xbrowser plugin update`: a look at what the marketplaces
 *    list for what is installed, and — for the plugins named, or with `--all` —
 *    the new version installed in place of the old one.
 *  - `runAutoUpdate` is the same without anybody asking: before the first plugin
 *    scan of a process, at most one look a day, and not a word on stdout. It
 *    replaces what is outdated, unless the new version wants an answer from a
 *    person: that is left in the state file for `xbrowser plugin update <name> --yes`.
 *
 * Only marketplace installs the manifest records are updated here. A plugin
 * from git, npm, a URL or a directory is what its owner put there, and one
 * installed before there was a manifest has no recorded source to update from.
 *
 * An update is new code, and goes through the framework's access gate again
 * (AGENTS.md §10.0.9). `reviewed` is said again only for a listing on an
 * official marketplace, as it is for an install; the automatic update never
 * answers the gate for a person (`yes` is always false), and talks to it on
 * streams that are nobody's terminal, so that it can neither print nor wait.
 *
 * Every dependency can be swapped (`UpdaterDeps`); the defaults are the real
 * installer, the configured marketplaces, the files in the plugins directory,
 * the process's environment and clock.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { PassThrough, Writable } from 'stream';
import {
  PluginAccessConfirmationRequiredError,
  PluginAccessDeclinedError,
  type InstallIo,
  type InstalledPlugin as CoreInstalledPlugin,
  type UpdateResult as CoreUpdateResult,
} from '@dyyz1993/xcli-core';
import { getPluginSettings, isOfficialMarketplace, parseConfigBoolean, type PluginSettings } from '../config.js';
import { errMsg } from '../utils/error.js';
import { readJsonFile } from '../utils/json-file.js';
import { ensureProxyFetch } from '../utils/proxy-fetch.js';
import { compareVersions } from './discovery.js';
import { PluginInstaller } from './installer.js';
import { MarketplaceSourceKind, type MarketplaceListing } from './install-sources/marketplace.js';
import type { InstalledPlugin } from './installer-types.js';

// ---- what the updater works with --------------------------------------------------------------------

/** What an installer is to the updater: what is installed and where, how an update is applied, and where it asks the marketplaces. */
export interface UpdaterInstaller {
  getPluginsDir(): string;
  list(): Promise<InstalledPlugin[]>;
  /** the marketplaces the installer installs from; a listing looked up here is the one an update takes */
  marketplaceSource?: MarketplaceLookup;
  core: {
    list(): Promise<CoreInstalledPlugin[]>;
    update(name: string, options: UpdateCallOptions): Promise<CoreUpdateResult>;
  };
}

/** The options the framework's `update` is given. */
export interface UpdateCallOptions {
  reviewed?: boolean;
  yes?: boolean;
  io?: InstallIo;
}

/** The marketplaces as the updater asks them. */
export interface MarketplaceLookup {
  lookup(slug: string, options?: { signal?: AbortSignal }): Promise<MarketplaceListing>;
}

export type UpdateCheckState = 'current' | 'unknown' | 'outdated' | 'unavailable' | 'not-from-marketplace' | 'legacy';
export type UpdateOutcome = 'updated' | 'current' | 'needs-confirmation' | 'failed';

/** What one installed plugin is, next to what the marketplace lists for it. */
export interface PluginUpdateCheck {
  /** the directory name `plugin list` shows */
  name: string;
  /** the version installed now; empty when nothing records one */
  installedVersion: string;
  /** what the marketplace lists now; empty unless it answered */
  latestVersion: string;
  state: UpdateCheckState;
  /** one sentence more: why there is nothing to update, or what to do */
  note?: string;
  /** the marketplace that answered */
  marketplace?: string;
  /** the slug the plugin is asked for on the marketplaces; left out for what is not from one */
  slug?: string;
}

export interface PluginUpdateResult extends PluginUpdateCheck {
  /** how applying ended; left out when nothing was applied for this plugin */
  outcome?: UpdateOutcome;
}

/** A plugin whose new version waits for a person to accept its access report. */
export interface PendingUpdate {
  name: string;
  version: string;
  marketplace?: string;
  /** when it first waited */
  since: string;
}

export interface AutoUpdateRun {
  at: string;
  updated: string[];
  needsConfirmation: string[];
  failed: Array<{ name: string; message: string }>;
}

/** `.update-state.json` in the plugins directory: when the marketplaces were last looked at, and what waits. */
export interface AutoUpdateState {
  /** ISO time of the automatic update's last look at the marketplaces; null before the first */
  lastCheckAt: string | null;
  pending: PendingUpdate[];
  /** the last run that applied something; null when none did */
  lastRun: AutoUpdateRun | null;
}

export interface AutoUpdateStatus {
  enabled: boolean;
  lastCheckAt: string | null;
  pending: PendingUpdate[];
}

export interface UpdateStateIo {
  read(pluginsDir: string): AutoUpdateState | null;
  write(pluginsDir: string, state: AutoUpdateState): void;
}

/** Everything the updater depends on; left out, the real one is used. */
export interface UpdaterDeps {
  installer?: UpdaterInstaller;
  marketplace?: MarketplaceLookup;
  stateIo?: UpdateStateIo;
  now?: () => number;
  /** how long a look at the marketplaces is good for; a day */
  intervalMs?: number;
  /** how long one look at the marketplaces may take in all; ten seconds */
  budgetMs?: number;
  /** how long a lock is respected after its holder last touched it; ten minutes */
  lockStaleMs?: number;
  /** how long the command waits for a lock another update holds; ten seconds */
  lockWaitMs?: number;
  env?: () => Record<string, string | undefined>;
  settings?: () => PluginSettings;
  /** called with the names of the plugins the automatic update replaced */
  onUpdated?: (names: string[]) => void | Promise<void>;
  /** where the automatic update's one debug line goes; stderr */
  debug?: (line: string) => void;
  isAlive?: (pid: number) => boolean;
  /** the pid written into the lock; this process's */
  pid?: number;
  /** the streams the access gate talks on when the command applies an update; the process's */
  io?: InstallIo;
}

export interface ApplyOptions {
  yes?: boolean;
}

export interface UpdateCommand {
  /** directory names, as `plugin list` shows them — or the slug a plugin is listed under */
  names?: string[];
  all?: boolean;
  yes?: boolean;
}

export interface PluginUpdateRun {
  /** every installed plugin, in the order `plugin list` shows them */
  results: PluginUpdateResult[];
  /** the names given that are not installed: nothing was applied */
  unknown: string[];
  auto: AutoUpdateStatus;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BUDGET_MS = 10_000;
const DEFAULT_LOCK_STALE_MS = 10 * 60 * 1000;
const DEFAULT_LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 100;
/** After taking over a stale lock: how long before checking that it is still this process's */
const TAKEOVER_GRACE_MS = 200;
const STATE_FILE = '.update-state.json';
const LOCK_DIR = '.update-state.lock';
const PID_FILE = 'pid';
/** Set to off, the automatic update is off — for one command, or for a machine */
const AUTO_UPDATE_SWITCH = 'XBROWSER_PLUGIN_AUTO_UPDATE';
const GATE_REFUSALS = new Set(['PLUGIN_ACCESS_CONFIRMATION_REQUIRED', 'PLUGIN_ACCESS_DECLINED']);

let defaultInstaller: UpdaterInstaller | undefined;
let defaultMarketplace: MarketplaceLookup | undefined;

function installerFor(deps: UpdaterDeps): UpdaterInstaller {
  if (deps.installer) return deps.installer;
  defaultInstaller ??= new PluginInstaller();
  return defaultInstaller;
}

function marketplaceFor(deps: UpdaterDeps, installer: UpdaterInstaller): MarketplaceLookup {
  if (deps.marketplace) return deps.marketplace;
  // the installer's own: what a look finds is remembered for a moment, and the update takes the same listing
  if (installer.marketplaceSource) return installer.marketplaceSource;
  defaultMarketplace ??= new MarketplaceSourceKind();
  return defaultMarketplace;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The first of `values` that is a non-empty string, trimmed. */
function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** Whether a process of that pid is running: `process.kill(pid, 0)`. */
export function pidIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process is there, but it is another user's
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ---- the state file ---------------------------------------------------------------------------------

const fileStateIo: UpdateStateIo = {
  read(pluginsDir: string): AutoUpdateState | null {
    const raw = readJsonFile<Partial<AutoUpdateState> | null>(join(pluginsDir, STATE_FILE), null);
    return raw && typeof raw === 'object' ? cleanState(raw) : null;
  },
  write(pluginsDir: string, state: AutoUpdateState): void {
    // written beside the file and renamed into place: a run that dies midway leaves the old file, not half of one
    mkdirSync(pluginsDir, { recursive: true });
    const target = join(pluginsDir, STATE_FILE);
    const beside = `${target}.${process.pid}.tmp`;
    writeFileSync(beside, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(beside, target);
  },
};

/** A state read from disk with what does not belong left out, so that a corrupt file is a clean slate piece by piece. */
function cleanState(raw: Partial<AutoUpdateState>): AutoUpdateState {
  const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []);
  const pending: PendingUpdate[] = (Array.isArray(raw.pending) ? raw.pending : [])
    .filter((item): item is PendingUpdate => !!item && typeof item === 'object' && typeof item.name === 'string' && typeof item.version === 'string')
    .map((item) => ({
      name: item.name,
      version: item.version,
      ...(item.marketplace ? { marketplace: item.marketplace } : {}),
      since: typeof item.since === 'string' ? item.since : '',
    }));
  const run = raw.lastRun;
  return {
    lastCheckAt: typeof raw.lastCheckAt === 'string' && Number.isFinite(Date.parse(raw.lastCheckAt)) ? raw.lastCheckAt : null,
    pending,
    lastRun: run && typeof run.at === 'string'
      ? {
        at: run.at,
        updated: strings(run.updated),
        needsConfirmation: strings(run.needsConfirmation),
        failed: (Array.isArray(run.failed) ? run.failed : [])
          .filter((item): item is { name: string; message: string } => !!item && typeof item.name === 'string' && typeof item.message === 'string'),
      }
      : null,
  };
}

/** The state file as it is; a clean slate when there is none, or none that can be read. */
export function readUpdateState(pluginsDir: string, io: UpdateStateIo = fileStateIo): AutoUpdateState {
  return io.read(pluginsDir) ?? { lastCheckAt: null, pending: [], lastRun: null };
}

// ---- the lock ---------------------------------------------------------------------------------------

interface HeldLock {
  dir: string;
  pidFile: string;
  pid: number;
}

interface LockAccess {
  pid: number;
  isAlive(pid: number): boolean;
  now(): number;
  staleMs: number;
}

function lockAccess(deps: UpdaterDeps): LockAccess {
  return {
    pid: deps.pid ?? process.pid,
    isAlive: deps.isAlive ?? pidIsRunning,
    now: deps.now ?? Date.now,
    staleMs: deps.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
  };
}

/** Who holds the lock at `dir`, and when its file was last touched; null when there is no lock (or it vanished under the look). */
function lockHolder(dir: string, now: () => number): { pid: number | null; ageMs: number } | null {
  if (!existsSync(dir)) return null;
  const pidFile = join(dir, PID_FILE);
  try {
    const hasPidFile = existsSync(pidFile);
    const text = hasPidFile ? readFileSync(pidFile, 'utf8').trim() : '';
    return {
      pid: /^\d+$/.test(text) ? Number(text) : null,
      // the holder touches its pid file between updates; a lock with no pid file is as old as its directory
      ageMs: now() - statSync(hasPidFile ? pidFile : dir).mtimeMs,
    };
  } catch {
    // removed while being looked at: the next `mkdir` decides
    return null;
  }
}

function holdsLock(lock: HeldLock): boolean {
  try {
    return readFileSync(lock.pidFile, 'utf8').trim() === String(lock.pid);
  } catch {
    return false;
  }
}

/** Say that the lock is still this process's — and so restart the ten minutes another process gives it. */
function touchLock(lock: HeldLock): void {
  // read first: a lock that changed hands underneath is somebody else's now, and its pid file is not ours to write
  if (!holdsLock(lock)) return;
  try {
    writeFileSync(lock.pidFile, String(lock.pid));
  } catch {
    // could not touch it: the next check before an update sees whether it is still held
  }
}

function releaseLock(lock: HeldLock): void {
  try {
    // only our own pid file is taken away; a lock that changed hands underneath stays
    if (holdsLock(lock)) unlinkSync(lock.pidFile);
    rmdirSync(lock.dir);
  } catch {
    // already gone, or somebody else's now
  }
}

/**
 * Take the update lock — a directory made with `mkdir`, so that only one
 * process can — and write this process's pid into it.
 *
 * A lock is stale when its pid is not running, or when nothing has touched it
 * for `staleMs`; a stale one is removed and the lock taken in its place. `null`
 * when another live process holds it for longer than `waitMs`.
 */
async function acquireLock(pluginsDir: string, access: LockAccess, waitMs: number): Promise<HeldLock | null> {
  mkdirSync(pluginsDir, { recursive: true });
  const dir = join(pluginsDir, LOCK_DIR);
  const pidFile = join(dir, PID_FILE);
  const waitUntil = Date.now() + waitMs;
  let tookOver = false;

  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    try {
      mkdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const holder = lockHolder(dir, access.now);
      if (holder) {
        const stale = (holder.pid !== null && !access.isAlive(holder.pid)) || holder.ageMs > access.staleMs;
        if (!stale) {
          if (Date.now() >= waitUntil) return null;
          await sleep(LOCK_POLL_MS);
          continue;
        }
        tookOver = true;
        rmSync(dir, { recursive: true, force: true });
      }
      // a stale one removed, or one that vanished under the look: the next `mkdir` decides
      continue;
    }
    try {
      writeFileSync(pidFile, String(access.pid));
    } catch (error) {
      // a lock with no pid in it would look held for ten minutes: take it back and say nothing is held
      rmdirSync(dir);
      throw error;
    }
    const lock = { dir, pidFile, pid: access.pid };
    if (!tookOver) return lock;
    // Two processes can judge the same stale lock stale together, and the later one remove
    // what the earlier one just made. Give it a moment, then see whether the lock is still ours.
    await sleep(TAKEOVER_GRACE_MS);
    return holdsLock(lock) ? lock : null;
  }
  return null;
}

/** Run `fn` holding the update lock, and let go of it however `fn` ends. */
async function underLock<T>(
  deps: UpdaterDeps,
  pluginsDir: string,
  waitMs: number,
  fn: (lock: HeldLock) => Promise<T>,
): Promise<{ held: true; value: T } | { held: false; holder: number | null }> {
  const access = lockAccess(deps);
  const lock = await acquireLock(pluginsDir, access, waitMs);
  if (!lock) return { held: false, holder: lockHolder(join(pluginsDir, LOCK_DIR), access.now)?.pid ?? null };
  try {
    return { held: true, value: await fn(lock) };
  } finally {
    releaseLock(lock);
  }
}

// ---- looking at the marketplaces --------------------------------------------------------------------

/** The slug a plugin is asked for: what the manifest recorded, else what its package.json says, else its directory name. */
function slugOf(plugin: InstalledPlugin, recorded: CoreInstalledPlugin | undefined): string {
  const source = recorded?.source as { value?: unknown; slug?: unknown } | undefined;
  const fromRecord = firstString(source?.value, source?.slug, recorded?.resolved?.slug);
  if (fromRecord) return fromRecord;
  const pkg = readJsonFile<Record<string, unknown>>(join(plugin.path, 'package.json'), {});
  const xbrowser = pkg.xbrowser as { slug?: unknown } | undefined;
  const marketplace = pkg._marketplace as { slug?: unknown } | undefined;
  return firstString(xbrowser?.slug, marketplace?.slug) ?? plugin.name;
}

function installedVersion(plugin: InstalledPlugin, recorded: CoreInstalledPlugin | undefined): string {
  return firstString(recorded?.version, recorded?.resolved?.version, plugin.metadata?.version) ?? '';
}

/**
 * Ask the marketplaces what they list for every plugin installed from one, all
 * at once and within `budgetMs` in all. Nothing is changed. What has not
 * answered when the budget is over is `unavailable`, signal or no signal.
 */
async function look(
  installer: UpdaterInstaller,
  marketplace: MarketplaceLookup,
  budgetMs: number,
  selection?: readonly InstalledPlugin[],
): Promise<PluginUpdateCheck[]> {
  const recorded = new Map((await installer.core.list()).map((entry) => [entry.name, entry]));
  const checks: PluginUpdateCheck[] = [];
  const asked: Array<{ check: PluginUpdateCheck; slug: string }> = [];

  for (const plugin of selection ?? await installer.list()) {
    const version = installedVersion(plugin, recorded.get(plugin.name));
    if (plugin.source !== 'marketplace') {
      checks.push({
        name: plugin.name, installedVersion: version, latestVersion: '', state: 'not-from-marketplace',
        note: `installed from ${plugin.source}, not from a marketplace, so it is updated where it came from`,
      });
      continue;
    }
    // before the manifest, an install left no source to update from
    if (!plugin.installedAt) {
      const slug = slugOf(plugin, undefined);
      checks.push({
        name: plugin.name, installedVersion: version, latestVersion: '', state: 'legacy', slug,
        note: 'installed from a marketplace before installs were recorded, so there is no source to update from. '
          + `Reinstall it: xbrowser plugin install ${slug} --force`,
      });
      continue;
    }
    const slug = slugOf(plugin, recorded.get(plugin.name));
    const check: PluginUpdateCheck = { name: plugin.name, installedVersion: version, latestVersion: '', state: 'unavailable', slug };
    checks.push(check);
    asked.push({ check, slug });
  }

  if (asked.length > 0) {
    await ensureProxyFetch();
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`looking at the marketplaces timed out after ${budgetMs}ms`)),
      budgetMs,
    );
    // a lookup that honours the signal rejects with the reason; one that does not must not hold up the rest
    const over = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason));
    });
    try {
      await Promise.all(asked.map(async ({ check, slug }) => {
        try {
          const listing = await Promise.race([marketplace.lookup(slug, { signal: controller.signal }), over]);
          check.latestVersion = listing.version;
          check.marketplace = listing.marketplace;
          const order = compareVersions(listing.version, check.installedVersion);
          if (order === null) {
            check.state = 'unknown';
            check.note = `"${check.installedVersion || '(no version)'}" and "${listing.version}" cannot be compared, so nothing is updated`;
          } else {
            check.state = order > 0 ? 'outdated' : 'current';
          }
        } catch (error) {
          check.state = 'unavailable';
          check.note = reasonFor(error);
        }
      }));
    } finally {
      clearTimeout(timer);
    }
  }
  return checks;
}

/** Why a marketplace did not answer, in a line. Its "not found" names every marketplace it asked; the reasons are what matters. */
function reasonFor(error: unknown): string {
  const message = errMsg(error);
  const notFound = /^Plugin ".*?" not found on any marketplace \((.*)\)$/.exec(message);
  if (notFound) return notFound[1];
  return message || 'no answer';
}

/** Look, and nothing else: what every installed plugin is next to its marketplace listing. */
export async function checkUpdates(
  deps: UpdaterDeps = {},
  selection?: readonly InstalledPlugin[],
): Promise<PluginUpdateCheck[]> {
  const installer = installerFor(deps);
  return look(installer, marketplaceFor(deps, installer), deps.budgetMs ?? DEFAULT_BUDGET_MS, selection);
}

// ---- applying ---------------------------------------------------------------------------------------

/** Not a terminal on either side: the gate can neither print nor wait for an answer. */
function silentIo(): InstallIo {
  return { input: new PassThrough(), output: new Writable({ write(_chunk, _encoding, done) { done(); } }) };
}

function isGateRefusal(error: unknown): boolean {
  return error instanceof PluginAccessConfirmationRequiredError
    || error instanceof PluginAccessDeclinedError
    || GATE_REFUSALS.has((error as { code?: unknown } | null)?.code as string);
}

async function applyOutdated(
  outdated: PluginUpdateCheck[],
  options: { yes: boolean; io?: InstallIo },
  installer: UpdaterInstaller,
  lock: HeldLock,
): Promise<PluginUpdateResult[]> {
  const results: PluginUpdateResult[] = [];
  for (const check of outdated) {
    const result: PluginUpdateResult = { ...check };
    // Two processes must not replace the same plugin at once: if the lock changed hands, stop here
    if (!holdsLock(lock)) {
      result.outcome = 'failed';
      result.note = 'another process took over the update lock; run the update again';
      results.push(result);
      continue;
    }
    try {
      const { changed } = await installer.core.update(check.name, {
        reviewed: isOfficialMarketplace(check.marketplace ?? ''),
        yes: options.yes,
        ...(options.io ? { io: options.io } : {}),
      });
      result.outcome = changed ? 'updated' : 'current';
    } catch (error) {
      if (isGateRefusal(error)) {
        result.outcome = 'needs-confirmation';
        result.note = `需要你确认：xbrowser plugin update ${check.name} --yes`;
      } else {
        result.outcome = 'failed';
        result.note = errMsg(error);
      }
    }
    results.push(result);
    touchLock(lock);
  }
  return results;
}

const heldByAnother = (holder: number | null): string =>
  `another update is running${holder !== null ? ` (pid ${holder})` : ''}: try again when it is done`;

/** Apply the outdated among `checks`, one after the other, holding the update lock for the while; `settle` runs inside the lock, once they are applied. */
async function applyUnderLock(
  checks: PluginUpdateCheck[],
  options: { yes: boolean },
  deps: UpdaterDeps,
  installer: UpdaterInstaller,
  settle?: (results: PluginUpdateResult[]) => void,
): Promise<{ held: boolean; results: PluginUpdateResult[] }> {
  const outdated = checks.filter((check) => check.state === 'outdated');
  if (outdated.length === 0) return { held: true, results: [] };
  await ensureProxyFetch();
  const attempt = await underLock(deps, installer.getPluginsDir(), deps.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS, async (lock) => {
    const applied = await applyOutdated(outdated, { yes: options.yes, io: deps.io }, installer, lock);
    settle?.(applied);
    return applied;
  });
  if (!attempt.held) {
    return { held: false, results: outdated.map((check) => ({ ...check, outcome: 'failed', note: heldByAnother(attempt.holder) })) };
  }
  return { held: true, results: attempt.value };
}

/**
 * Install the new version of the plugins whose check says `outdated`; the
 * other checks are left alone. A refused access gate is `needs-confirmation`,
 * not a failure of the call.
 */
export async function applyUpdates(
  checks: PluginUpdateCheck[],
  options: ApplyOptions = {},
  deps: UpdaterDeps = {},
): Promise<PluginUpdateResult[]> {
  return (await applyUnderLock(checks, { yes: options.yes === true }, deps, installerFor(deps))).results;
}

/** What waits for confirmation after a run: what waited and is not current again or replaced, plus what this run left waiting. */
function nextPending(previous: PendingUpdate[], checks: PluginUpdateCheck[], results: PluginUpdateResult[], now: number): PendingUpdate[] {
  const stateOf = new Map(checks.map((check) => [check.name, check.state]));
  const outcomeOf = new Map(results.map((result) => [result.name, result.outcome]));
  const kept = previous.filter((pending) => stateOf.get(pending.name) !== 'current' && outcomeOf.get(pending.name) !== 'updated');
  for (const result of results) {
    if (result.outcome !== 'needs-confirmation') continue;
    const at = kept.findIndex((pending) => pending.name === result.name);
    const waiting: PendingUpdate = {
      name: result.name,
      version: result.latestVersion,
      ...(result.marketplace ? { marketplace: result.marketplace } : {}),
      since: at >= 0 ? kept[at].since : new Date(now).toISOString(),
    };
    if (at >= 0) kept[at] = waiting;
    else kept.push(waiting);
  }
  return kept;
}

function runRecord(results: PluginUpdateResult[], now: number): AutoUpdateRun {
  return {
    at: new Date(now).toISOString(),
    updated: results.filter((result) => result.outcome === 'updated').map((result) => result.name),
    needsConfirmation: results.filter((result) => result.outcome === 'needs-confirmation').map((result) => result.name),
    failed: results
      .filter((result) => result.outcome === 'failed')
      .map((result) => ({ name: result.name, message: result.note ?? '' })),
  };
}

// ---- the automatic update ----------------------------------------------------------------------------

const debugToStderr = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

const ofOutcome = (results: PluginUpdateResult[], outcome: UpdateOutcome): string =>
  results.filter((result) => result.outcome === outcome).map((result) => result.name).join(', ') || '-';

function summaryOf(checks: PluginUpdateCheck[], results: PluginUpdateResult[], leftWaiting: string[]): string {
  const outdated = checks.filter((check) => check.state === 'outdated').map((check) => check.name);
  const rest = (state: UpdateCheckState): number => checks.filter((check) => check.state === state).length;
  if (results.length === 0 && leftWaiting.length === 0) {
    return `looked at ${checks.length} marketplace plugins: ${rest('current')} current, ${rest('unavailable')} unavailable, ${rest('unknown')} incomparable, no confirmed updates`;
  }
  return `outdated: ${outdated.join(', ')}; updated: ${ofOutcome(results, 'updated')}; `
    + `waiting for confirmation: ${ofOutcome(results, 'needs-confirmation')}; failed: ${ofOutcome(results, 'failed')}`
    + (leftWaiting.length ? `; already waiting, not tried again: ${leftWaiting.join(', ')}` : '');
}

/**
 * The automatic update: before the first plugin scan of a process, at most one
 * look a day. It replaces what is outdated, quietly; what needs a person's
 * answer is written down for `xbrowser plugin update <name> --yes`.
 *
 * Off with `XBROWSER_PLUGIN_AUTO_UPDATE=off`, under vitest, or with
 * `plugins.autoUpdate` off — and then nothing is locked, nothing is written.
 * One line to stderr under `XBROWSER_DEBUG`; nothing else is ever heard of it,
 * and nothing it runs into is thrown.
 */
export async function runAutoUpdate(deps: UpdaterDeps = {}): Promise<void> {
  try {
    const updated = await autoUpdate(deps);
    if (updated.length > 0) await deps.onUpdated?.(updated);
  } catch {
    // best effort by definition: whatever went wrong, the plugins still load
  }
}

async function autoUpdate(deps: UpdaterDeps): Promise<string[]> {
  const env = deps.env ?? (() => process.env);
  if (parseConfigBoolean(env()[AUTO_UPDATE_SWITCH]) === false) return [];
  // under vitest nothing reaches out, and nothing touches the real home directory
  if (env().VITEST_WORKER_ID) return [];
  if (!(deps.settings ?? getPluginSettings)().autoUpdate) return [];

  const installer = installerFor(deps);
  if (!(await installer.list()).some((plugin) => plugin.source === 'marketplace')) return [];

  const say = (line: string): void => {
    if (env().XBROWSER_DEBUG) (deps.debug ?? debugToStderr)(`[plugin-update] ${line}`);
  };
  const attempt = await underLock(deps, installer.getPluginsDir(), 0, async (lock) => {
    const pluginsDir = installer.getPluginsDir();
    const io = deps.stateIo ?? fileStateIo;
    const now = deps.now ?? Date.now;
    const previous = readUpdateState(pluginsDir, io);
    const lastCheck = previous.lastCheckAt ? Date.parse(previous.lastCheckAt) : NaN;
    if (Number.isFinite(lastCheck) && now() - lastCheck < (deps.intervalMs ?? DAY_MS)) {
      say('not looking again yet: the last look was less than a day ago');
      return [];
    }

    const checks = await look(installer, marketplaceFor(deps, installer), deps.budgetMs ?? DEFAULT_BUDGET_MS);
    // One look a day, whether it went well or not: a bad network is not asked again at every start
    const checked: AutoUpdateState = { ...previous, lastCheckAt: new Date(now()).toISOString() };
    io.write(pluginsDir, checked);

    // What waits for a person at the version it waits for is not downloaded and refused again
    // every day; a newer version than the one waiting is tried, and may not need a person.
    const waiting = new Map(checked.pending.map((pending) => [pending.name, pending.version]));
    const isWaiting = (check: PluginUpdateCheck): boolean => waiting.get(check.name) === check.latestVersion;
    const outdated = checks.filter((check) => check.state === 'outdated');
    const leftWaiting = outdated.filter(isWaiting).map((check) => check.name);

    const results = await applyOutdated(
      outdated.filter((check) => !isWaiting(check)),
      { yes: false, io: silentIo() },
      installer,
      lock,
    );
    // what waited and is current again stops waiting, whether or not this run replaced anything
    io.write(pluginsDir, {
      ...checked,
      pending: nextPending(checked.pending, checks, results, now()),
      ...(results.length > 0 ? { lastRun: runRecord(results, now()) } : {}),
    });
    say(summaryOf(checks, results, leftWaiting));
    return results.filter((result) => result.outcome === 'updated').map((result) => result.name);
  });
  if (!attempt.held) {
    say('not looking: another update holds the lock');
    return [];
  }
  return attempt.value;
}

// ---- the command ------------------------------------------------------------------------------------

/**
 * `xbrowser plugin update`: a look, and — for the plugins named, or with `all`
 * — what is outdated replaced. A look alone changes nothing: no lock, no state
 * file. A name that is not installed stops the command before anything is applied.
 */
export async function runUpdate(options: UpdateCommand = {}, deps: UpdaterDeps = {}): Promise<PluginUpdateRun> {
  const installer = installerFor(deps);
  const checks = await look(installer, marketplaceFor(deps, installer), deps.budgetMs ?? DEFAULT_BUDGET_MS);
  const settings = deps.settings ?? getPluginSettings;
  const pluginsDir = installer.getPluginsDir();
  const io = deps.stateIo ?? fileStateIo;
  const now = deps.now ?? Date.now;
  const results: PluginUpdateResult[] = checks.map((check) => ({ ...check }));

  // a plugin goes by the name `plugin list` shows, or by the slug it is listed under
  const byName = new Map(checks.map((check) => [check.name, check]));
  const bySlug = new Map(checks.flatMap((check) => (check.slug ? [[check.slug, check] as const] : [])));
  const named = (name: string): PluginUpdateCheck | undefined => byName.get(name) ?? bySlug.get(name);

  const names = options.names ?? [];
  const unknown = names.filter((name) => !named(name));
  const finish = (): PluginUpdateRun => {
    const state = readUpdateState(pluginsDir, io);
    return { results, unknown, auto: { enabled: settings().autoUpdate, lastCheckAt: state.lastCheckAt, pending: state.pending } };
  };
  if (unknown.length > 0) return finish();

  const wanted = options.all
    ? checks.filter((check) => check.state === 'outdated')
    : names.flatMap((name) => {
      const check = named(name);
      return check?.state === 'outdated' ? [check] : [];
    });
  if (wanted.length > 0) {
    // what waits for confirmation follows the run, read and written while the lock is held
    const applied = await applyUnderLock(wanted, { yes: options.yes === true }, deps, installer, (appliedResults) => {
      const previous = readUpdateState(pluginsDir, io);
      io.write(pluginsDir, { ...previous, pending: nextPending(previous.pending, checks, appliedResults, now()), lastRun: runRecord(appliedResults, now()) });
    });
    for (const result of applied.results) {
      results[checks.findIndex((check) => check.name === result.name)] = result;
    }
  }
  return finish();
}
