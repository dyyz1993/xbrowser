/**
 * `src/plugin/updater.ts` — what is new on the marketplaces for the plugins
 * installed from one, applying it, and the automatic update that runs before
 * the first plugin scan.
 *
 * Everything the updater touches is a stand-in here: the installer, the
 * marketplaces, the clock, the environment. No network, and no real
 * `~/.xbrowser`: the plugins directory is a scratch directory in every test.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  PluginAccessConfirmationRequiredError,
  PluginAccessDeclinedError,
  PluginNotFoundError,
  type InstalledPlugin as CoreInstalledPlugin,
} from '@dyyz1993/xcli-core';
import type { InstalledPlugin } from '../../src/plugin/installer-types.js';
import type { MarketplaceListing } from '../../src/plugin/install-sources/marketplace.js';
import {
  applyUpdates,
  checkUpdates,
  pidIsRunning,
  readUpdateState,
  runAutoUpdate,
  runUpdate,
  type PluginUpdateCheck,
  type UpdaterDeps,
  type UpdaterInstaller,
} from '../../src/plugin/updater.js';

vi.mock('../../src/utils/proxy-fetch.js', () => ({ ensureProxyFetch: vi.fn().mockResolvedValue(undefined) }));

const OFFICIAL = 'https://marketplace.xbrowser.dev';
const THIRD_PARTY = 'https://plugins.example.net';
const NOW = Date.parse('2026-12-26T10:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const iso = (ms: number): string => new Date(ms).toISOString();

const LOCK_DIR = '.update-state.lock';
const PID_FILE = 'pid';
const STATE_FILE = '.update-state.json';

let root: string;
/** The plugins directory: where the plugins, the lock and the state file live. */
let dir: string;
const lockDir = (): string => join(dir, LOCK_DIR);
const pidFile = (): string => join(dir, LOCK_DIR, PID_FILE);
const stateFile = (): string => join(dir, STATE_FILE);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xb-updater-'));
  dir = join(root, 'plugins');
  mkdirSync(dir);
  // should anything here reach for the network, it fails instead of leaving the machine
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('no network in this test'))));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

// ---- stand-ins -------------------------------------------------------------------------------------

interface Fixture {
  /** what `plugin list` shows */
  entry: InstalledPlugin;
  /** what the manifest records; left out for a plugin installed before there was one */
  recorded?: CoreInstalledPlugin;
}

const pluginDir = (name: string): string => join(dir, name);

function fromMarketplace(
  name: string,
  version: string,
  options: { slug?: string; marketplace?: string; legacy?: boolean } = {},
): Fixture {
  const slug = options.slug ?? name;
  const baseUrl = options.marketplace ?? OFFICIAL;
  const installedAt = options.legacy ? '' : iso(NOW - 10 * HOUR);
  return {
    entry: {
      id: name, name, path: pluginDir(name), source: 'marketplace', installedAt,
      metadata: { id: slug, name, description: '', version, author: '' },
    },
    recorded: {
      name, version, path: pluginDir(name),
      source: { type: 'marketplace', value: slug, slug, name },
      resolved: { slug, version, marketplace: baseUrl },
      installedAt, warnings: [],
    },
  };
}

function fromElsewhere(name: string, source: 'git' | 'npm' | 'url' | 'local' | 'builtin'): Fixture {
  return {
    entry: {
      id: name, name, path: pluginDir(name), source, installedAt: iso(NOW),
      metadata: { id: name, name, description: '', version: '1.0.0', author: '' },
    },
  };
}

function fakeInstaller(fixtures: Fixture[]): {
  installer: UpdaterInstaller;
  update: ReturnType<typeof vi.fn<(name: string, options: Record<string, unknown>) => Promise<unknown>>>;
  list: ReturnType<typeof vi.fn>;
} {
  const update = vi.fn<(name: string, options: Record<string, unknown>) => Promise<unknown>>();
  const list = vi.fn(async (): Promise<InstalledPlugin[]> => fixtures.map((fixture) => fixture.entry));
  const coreList = vi.fn(async (): Promise<CoreInstalledPlugin[]> => fixtures.flatMap((f) => (f.recorded ? [f.recorded] : [])));
  return {
    update,
    list,
    installer: {
      getPluginsDir: () => dir,
      list,
      core: { list: coreList, update: update as unknown as UpdaterInstaller['core']['update'] },
    },
  };
}

type Answer = MarketplaceListing | Error | { hang: 'abort' | 'ignore' };

/** The marketplaces as a stand-in: `answers` by slug, "not found" for the rest. */
function fakeMarketplace(answers: Record<string, Answer> = {}): { lookup: ReturnType<typeof vi.fn> } {
  const lookup = vi.fn(async (slug: string, options?: { signal?: AbortSignal }): Promise<MarketplaceListing> => {
    const answer: Answer = answers[slug] ?? new PluginNotFoundError(`Plugin "${slug}" not found on any marketplace (${OFFICIAL}: HTTP 404)`);
    if ('hang' in answer) {
      // `abort`: answers the abort signal as the real lookup does; `ignore`: never settles at all
      return new Promise<MarketplaceListing>((_resolve, reject) => {
        if (answer.hang === 'abort') options?.signal?.addEventListener('abort', () => reject(options.signal?.reason));
      });
    }
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { lookup };
}

const listing = (slug: string, version: string, baseUrl: string = OFFICIAL): MarketplaceListing => ({
  slug, name: slug, version, marketplace: baseUrl, status: 'approved',
});

const outdated = (name: string, from: string, to: string, baseUrl: string = OFFICIAL): PluginUpdateCheck => ({
  name, installedVersion: from, latestVersion: to, state: 'outdated', marketplace: baseUrl,
});

const installedAt = (version: string): CoreInstalledPlugin => ({
  name: 'replaced', version, path: pluginDir('replaced'),
  source: { type: 'marketplace', value: 'replaced', slug: 'replaced' }, resolved: { slug: 'replaced', version }, installedAt: iso(NOW), warnings: [],
});
/** What the framework's `update` answers: the plugin as it is now, and whether that is another one. */
const replacedWith = (version: string, changed = true) => ({ plugin: installedAt(version), changed, previous: installedAt('0.0.1') });

/** The gate's refusal: the report has every field `formatAccessReport` reads (core 0.23 added `dependencies`). */
const RISKY_REPORT = {
  name: 'gated', version: '1.1.0', dir: '/plugins/gated', sites: [], infrastructureHosts: [], usesLoginState: false,
  loginEvidence: [], capabilities: [{ id: 'shell', what: 'Run shell commands', evidence: ['index.ts:1  execSync("ls")'] }],
  declared: [], undeclared: [], risk: 'high', filesScanned: 1, dependencies: [],
};
const gateWantsAPerson = (): PluginAccessConfirmationRequiredError =>
  new PluginAccessConfirmationRequiredError('gated', RISKY_REPORT as never, 'xbrowser');

const settingsOn = { marketplaces: [OFFICIAL], autoInstall: false, autoUpdate: true };
const settingsOff = { ...settingsOn, autoUpdate: false };
/** The environment without vitest's mark and without the switch: the automatic update runs. */
const noEnv = (): Record<string, string | undefined> => ({});

/** A lock as another process left it: `pid` in its file, last touched `ageMs` before the clock's now. */
function lockOf(pid: number | 'nobody', ageMs: number, clock: () => number = () => NOW): void {
  mkdirSync(lockDir(), { recursive: true });
  if (pid !== 'nobody') writeFileSync(pidFile(), String(pid));
  const touched = (clock() - ageMs) / 1000;
  utimesSync(lockDir(), touched, touched);
  if (pid !== 'nobody') utimesSync(pidFile(), touched, touched);
}

const stateWritten = (): unknown => JSON.parse(readFileSync(stateFile(), 'utf8'));

/** The dependencies of an automatic run that is allowed to run: no vitest mark, the setting on, a fixed clock. */
function autoDeps(installer: UpdaterInstaller, marketplace: { lookup: ReturnType<typeof vi.fn> }, extra: Partial<UpdaterDeps> = {}): UpdaterDeps {
  return { installer, marketplace, env: noEnv, settings: () => settingsOn, now: () => NOW, ...extra };
}

// ---- looking ---------------------------------------------------------------------------------------

describe('checkUpdates — the five states of a plugin', () => {
  it('outdated: the marketplace lists a newer version than the one installed', async () => {
    const { installer } = fakeInstaller([fromMarketplace('twitter', '4.1.4')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '4.2.1') });

    const checks = await checkUpdates({ installer, marketplace });

    expect(checks).toMatchObject([{ name: 'twitter', installedVersion: '4.1.4', latestVersion: '4.2.1', state: 'outdated', marketplace: OFFICIAL }]);
    expect(marketplace.lookup).toHaveBeenCalledWith('twitter', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('current: the same version — and when what is installed is newer than the listing', async () => {
    const { installer } = fakeInstaller([fromMarketplace('twitter', '4.2.1'), fromMarketplace('github', '2.1.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '4.2.1'), github: listing('github', '2.0.0') });

    const checks = await checkUpdates({ installer, marketplace });

    expect(checks.map((check) => [check.name, check.state])).toEqual([['twitter', 'current'], ['github', 'current']]);
    expect(checks[0].latestVersion).toBe('4.2.1');
  });

  it('current, saying so, when the two versions cannot be compared', async () => {
    const { installer } = fakeInstaller([fromMarketplace('odd', '1.0')]);
    const marketplace = fakeMarketplace({ odd: listing('odd', '1.0.1') });

    const checks = await checkUpdates({ installer, marketplace });

    expect(checks).toMatchObject([{ name: 'odd', state: 'current', installedVersion: '1.0', latestVersion: '1.0.1' }]);
    expect(checks[0].note).toContain('compare');
  });

  it('unavailable: no listing, a marketplace that is down, a lookup that fails — each with its reason', async () => {
    const { installer } = fakeInstaller([fromMarketplace('gone', '1.0.0'), fromMarketplace('down', '1.0.0'), fromMarketplace('broken', '1.0.0')]);
    const marketplace = fakeMarketplace({
      down: new Error('fetch failed: ECONNREFUSED'),
      broken: new TypeError('response.json is not a function'),
    });

    const checks = await checkUpdates({ installer, marketplace });

    expect(checks.map((check) => [check.name, check.state])).toEqual([
      ['gone', 'unavailable'], ['down', 'unavailable'], ['broken', 'unavailable'],
    ]);
    expect(checks[0].note).toContain('HTTP 404');
    expect(checks[1].note).toContain('ECONNREFUSED');
    expect(checks[2].note).toContain('response.json');
    expect(checks.every((check) => check.latestVersion === '')).toBe(true);
  });

  it('not-from-marketplace: git, npm, url, local and built-in plugins are left alone, and not asked for', async () => {
    const fixtures = [
      fromElsewhere('from-git', 'git'), fromElsewhere('from-npm', 'npm'), fromElsewhere('from-url', 'url'),
      fromElsewhere('from-local', 'local'), fromElsewhere('pack', 'builtin'),
    ];
    const { installer } = fakeInstaller(fixtures);
    const marketplace = fakeMarketplace();

    const checks = await checkUpdates({ installer, marketplace });

    expect(checks.map((check) => check.name)).toEqual(['from-git', 'from-npm', 'from-url', 'from-local', 'pack']);
    expect(checks.every((check) => check.state === 'not-from-marketplace')).toBe(true);
    expect(checks[0].note).toContain('git');
    expect(marketplace.lookup).not.toHaveBeenCalled();
  });

  it('legacy: installed from a marketplace before the manifest, it is not updated, and is told to reinstall', async () => {
    const { installer } = fakeInstaller([fromMarketplace('old', '1.0.0', { legacy: true })]);
    const marketplace = fakeMarketplace({ old: listing('old', '2.0.0') });

    const checks = await checkUpdates({ installer, marketplace });

    expect(checks).toMatchObject([{ name: 'old', state: 'legacy', installedVersion: '1.0.0' }]);
    expect(checks[0].note).toContain('xbrowser plugin install old --force');
    expect(marketplace.lookup).not.toHaveBeenCalled();
  });
});

describe('checkUpdates — which slug is asked for', () => {
  async function slugAsked(recorded: Partial<CoreInstalledPlugin>, name = 'plugin', pkg?: Record<string, unknown>): Promise<string> {
    const fixture = fromMarketplace(name, '1.0.0');
    fixture.recorded = { ...fixture.recorded, ...recorded } as CoreInstalledPlugin;
    const { installer } = fakeInstaller([fixture]);
    if (pkg) {
      mkdirSync(pluginDir(name), { recursive: true });
      writeFileSync(join(pluginDir(name), 'package.json'), JSON.stringify(pkg));
    }
    const marketplace = fakeMarketplace({ [name]: listing(name, '1.0.0') });

    await checkUpdates({ installer, marketplace });

    expect(marketplace.lookup).toHaveBeenCalledTimes(1);
    return marketplace.lookup.mock.calls[0][0] as string;
  }

  it('source.value first, then source.slug, then resolved.slug', async () => {
    expect(await slugAsked({ source: { type: 'marketplace', value: 'asked-as', slug: 'listed-as' }, resolved: { slug: 'resolved-as' } })).toBe('asked-as');
    expect(await slugAsked({ source: { type: 'marketplace', slug: 'listed-as' }, resolved: { slug: 'resolved-as' } })).toBe('listed-as');
    expect(await slugAsked({ source: { type: 'marketplace' }, resolved: { slug: 'resolved-as' } })).toBe('resolved-as');
  });

  it("the plugin's package.json — xbrowser.slug, then _marketplace.slug — then its directory name", async () => {
    const none = { source: { type: 'marketplace' }, resolved: {} };
    expect(await slugAsked(none, 'plugin', { xbrowser: { slug: 'pkg-slug' }, _marketplace: { slug: 'mp-slug' } })).toBe('pkg-slug');
    expect(await slugAsked(none, 'plugin', { _marketplace: { slug: 'mp-slug' } })).toBe('mp-slug');
    expect(await slugAsked(none, 'directory-name')).toBe('directory-name');
  });
});

describe('checkUpdates — the time budget', () => {
  it('what has not answered when the budget runs out is unavailable, saying so, and its signal is aborted', async () => {
    const { installer } = fakeInstaller([fromMarketplace('slow', '1.0.0')]);
    const marketplace = fakeMarketplace({ slow: { hang: 'abort' } });

    const checks = await checkUpdates({ installer, marketplace, budgetMs: 30 });

    expect(checks).toMatchObject([{ name: 'slow', state: 'unavailable', latestVersion: '' }]);
    expect(checks[0].note).toContain('timed out');
    expect(marketplace.lookup.mock.calls[0][1].signal.aborted).toBe(true);
  }, 5000);

  it('answers that arrived before the budget are kept', async () => {
    const { installer } = fakeInstaller([fromMarketplace('quick', '1.0.0'), fromMarketplace('slow', '1.0.0')]);
    const marketplace = fakeMarketplace({ quick: listing('quick', '1.1.0'), slow: { hang: 'ignore' } });

    const checks = await checkUpdates({ installer, marketplace, budgetMs: 30 });

    expect(checks).toMatchObject([
      { name: 'quick', state: 'outdated', latestVersion: '1.1.0' },
      { name: 'slow', state: 'unavailable' },
    ]);
  }, 5000);

  it('does not wait for a lookup that ignores the abort signal', async () => {
    const { installer } = fakeInstaller([fromMarketplace('stuck', '1.0.0')]);
    const marketplace = fakeMarketplace({ stuck: { hang: 'ignore' } });

    const checks = await checkUpdates({ installer, marketplace, budgetMs: 30 });

    expect(checks).toMatchObject([{ name: 'stuck', state: 'unavailable' }]);
    expect(checks[0].note).toContain('timed out');
  }, 5000);
});

// ---- applying --------------------------------------------------------------------------------------

describe('applyUpdates — how applying an update can end', () => {
  const holdsNothing = (): void => expect(existsSync(lockDir())).toBe(false);

  it('updated: the installer replaced the plugin — the versions are those before and after', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '4.1.4')]);
    update.mockResolvedValue(replacedWith('4.2.1'));

    const results = await applyUpdates([outdated('twitter', '4.1.4', '4.2.1')], {}, { installer });

    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toBe('twitter');
    expect(results).toMatchObject([{ name: 'twitter', state: 'outdated', outcome: 'updated', installedVersion: '4.1.4', latestVersion: '4.2.1' }]);
    holdsNothing();
  });

  it('current: the installer found nothing changed', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '4.1.4')]);
    update.mockResolvedValue(replacedWith('4.1.4', false));

    const results = await applyUpdates([outdated('twitter', '4.1.4', '4.2.1')], {}, { installer });

    expect(results).toMatchObject([{ name: 'twitter', outcome: 'current', latestVersion: '4.2.1' }]);
  });

  it('needs-confirmation: the access gate wants a person — either refusal — and says how to give it', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '4.1.4'), fromMarketplace('github', '2.0.0')]);
    // rejected at the call, not here: a promise nobody awaits would be an unhandled rejection
    update.mockRejectedValueOnce(gateWantsAPerson());
    update.mockRejectedValueOnce(new PluginAccessDeclinedError('github'));

    const results = await applyUpdates([outdated('twitter', '4.1.4', '4.2.1'), outdated('github', '2.0.0', '2.1.0')], {}, { installer });

    expect(results.map((result) => [result.name, result.outcome])).toEqual([['twitter', 'needs-confirmation'], ['github', 'needs-confirmation']]);
    expect(results[0].note).toContain('xbrowser plugin update twitter --yes');
    expect(results[1].note).toContain('xbrowser plugin update github --yes');
    holdsNothing();
  });

  it('failed: any other error, with its message — and one failure does not stop the next', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '4.1.4'), fromMarketplace('github', '2.0.0')]);
    update.mockRejectedValueOnce(new Error('npm install failed: EAI_AGAIN'));
    update.mockResolvedValueOnce(replacedWith('2.1.0'));

    const results = await applyUpdates([outdated('twitter', '4.1.4', '4.2.1'), outdated('github', '2.0.0', '2.1.0')], {}, { installer });

    expect(results.map((result) => [result.name, result.outcome])).toEqual([['twitter', 'failed'], ['github', 'updated']]);
    expect(results[0].note).toContain('npm install failed: EAI_AGAIN');
    holdsNothing();
  });

  it('--yes gets a gated update through', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '4.1.4')]);
    // the framework's gate as it behaves away from a terminal: nobody confirmed, nobody can be asked
    update.mockImplementation((_name: string, options: { yes?: boolean }) =>
      options.yes === true ? Promise.resolve(replacedWith('4.2.1')) : Promise.reject(gateWantsAPerson()));

    const refused = await applyUpdates([outdated('twitter', '4.1.4', '4.2.1')], {}, { installer });
    const accepted = await applyUpdates([outdated('twitter', '4.1.4', '4.2.1')], { yes: true }, { installer });

    expect(refused).toMatchObject([{ outcome: 'needs-confirmation' }]);
    expect(accepted).toMatchObject([{ outcome: 'updated' }]);
  });

  it('reviewed is given only for a listing on an official marketplace — with or without --yes', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '4.1.4'), fromMarketplace('mirror-only', '1.0.0', { marketplace: THIRD_PARTY })]);
    update.mockResolvedValue(replacedWith('9.9.9'));

    await applyUpdates([outdated('twitter', '4.1.4', '4.2.1', OFFICIAL), outdated('mirror-only', '1.0.0', '1.1.0', THIRD_PARTY)], {}, { installer });
    await applyUpdates([outdated('mirror-only', '1.0.0', '1.1.0', THIRD_PARTY)], { yes: true }, { installer });

    expect(update.mock.calls.map((call) => [call[0], (call[1] as { reviewed?: boolean }).reviewed, (call[1] as { yes?: boolean }).yes])).toEqual([
      ['twitter', true, false],
      ['mirror-only', false, false],
      ['mirror-only', false, true],
    ]);
  });

  it('applies only what is outdated; the other checks are left as they are', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '4.1.4'), fromMarketplace('github', '2.0.0')]);
    update.mockResolvedValue(replacedWith('4.2.1'));
    const checks: PluginUpdateCheck[] = [
      outdated('twitter', '4.1.4', '4.2.1'),
      { name: 'github', installedVersion: '2.0.0', latestVersion: '2.0.0', state: 'current' },
      { name: 'zhihu', installedVersion: '1.0.0', latestVersion: '', state: 'not-from-marketplace' },
    ];

    const results = await applyUpdates(checks, {}, { installer });

    expect(update).toHaveBeenCalledTimes(1);
    expect(results.map((result) => result.name)).toEqual(['twitter']);
  });

  it('waits for the lock another update holds, and gives up saying whose it is', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '4.1.4')]);
    lockOf(process.pid, MINUTE);
    update.mockResolvedValue(replacedWith('4.2.1'));

    const results = await applyUpdates([outdated('twitter', '4.1.4', '4.2.1')], {}, { installer, now: () => NOW, lockWaitMs: 200 });

    expect(update).not.toHaveBeenCalled();
    expect(results).toMatchObject([{ name: 'twitter', outcome: 'failed' }]);
    expect(results[0].note).toContain(String(process.pid));
    // the lock is the other process's: it is still there
    expect(existsSync(lockDir())).toBe(true);
  });
});

// ---- the automatic update --------------------------------------------------------------------------

describe('runAutoUpdate — when it does nothing at all', () => {
  const nothingHappened = (marketplace: { lookup: ReturnType<typeof vi.fn> }, update: ReturnType<typeof vi.fn>): void => {
    expect(marketplace.lookup).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(existsSync(lockDir())).toBe(false);
    expect(existsSync(stateFile())).toBe(false);
  };

  it('while XBROWSER_PLUGIN_AUTO_UPDATE is off', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });

    await runAutoUpdate(autoDeps(installer, marketplace, { env: () => ({ XBROWSER_PLUGIN_AUTO_UPDATE: 'off' }) }));

    nothingHappened(marketplace, update);
  });

  it('under vitest', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });

    await runAutoUpdate(autoDeps(installer, marketplace, { env: () => ({ VITEST_WORKER_ID: '1' }) }));

    nothingHappened(marketplace, update);
  });

  it('while the setting is off', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });

    await runAutoUpdate(autoDeps(installer, marketplace, { settings: () => settingsOff }));

    nothingHappened(marketplace, update);
  });

  it('when no plugin is from a marketplace', async () => {
    const { installer, update } = fakeInstaller([fromElsewhere('from-git', 'git'), fromElsewhere('from-local', 'local')]);
    const marketplace = fakeMarketplace();

    await runAutoUpdate(autoDeps(installer, marketplace));

    nothingHappened(marketplace, update);
  });

  it('within a day of the last check — however that check went', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });
    const before = JSON.stringify({ lastCheckAt: iso(NOW - 23 * HOUR), pending: [], lastRun: null });
    writeFileSync(stateFile(), before);

    await runAutoUpdate(autoDeps(installer, marketplace));

    expect(marketplace.lookup).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(existsSync(lockDir())).toBe(false);
    // and the state file is as it was
    expect(readFileSync(stateFile(), 'utf8')).toBe(before);
  });
});

describe('runAutoUpdate — a run', () => {
  it('looks after a day, replaces what is outdated, stamps the check, and tells onUpdated', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0'), fromMarketplace('github', '2.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0'), github: listing('github', '2.0.0') });
    update.mockResolvedValue(replacedWith('1.1.0'));
    writeFileSync(stateFile(), JSON.stringify({ lastCheckAt: iso(NOW - 25 * HOUR), pending: [], lastRun: null }));
    const onUpdated = vi.fn();

    await runAutoUpdate(autoDeps(installer, marketplace, { onUpdated }));

    expect(marketplace.lookup).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toBe('twitter');
    // the listing is on an official marketplace: reviewed; and the automatic update never consents for a person
    expect(update.mock.calls[0][1]).toMatchObject({ reviewed: true, yes: false });
    expect(stateWritten()).toMatchObject({
      lastCheckAt: iso(NOW),
      pending: [],
      lastRun: { at: iso(NOW), updated: ['twitter'], needsConfirmation: [], failed: [] },
    });
    expect(onUpdated).toHaveBeenCalledWith(['twitter']);
    expect(existsSync(lockDir())).toBe(false);
  });

  it('goes by its interval, not by a day hard-wired', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });
    update.mockResolvedValue(replacedWith('1.1.0'));
    writeFileSync(stateFile(), JSON.stringify({ lastCheckAt: iso(NOW - 2 * HOUR), pending: [], lastRun: null }));

    await runAutoUpdate(autoDeps(installer, marketplace, { intervalMs: HOUR }));

    expect(update).toHaveBeenCalledTimes(1);
  });

  it('stamps lastCheckAt when the marketplaces cannot be reached, so a bad network is not retried at every start', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: new Error('fetch failed') });

    await runAutoUpdate(autoDeps(installer, marketplace));

    expect(update).not.toHaveBeenCalled();
    expect(readUpdateState(dir)).toMatchObject({ lastCheckAt: iso(NOW), pending: [] });
    expect(existsSync(lockDir())).toBe(false);
  });

  it('skips while another process holds the lock', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });
    lockOf(process.pid, MINUTE);

    await runAutoUpdate(autoDeps(installer, marketplace));

    expect(marketplace.lookup).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(existsSync(stateFile())).toBe(false);
    expect(readFileSync(pidFile(), 'utf8')).toBe(String(process.pid));
  });

  it('takes over the lock of a process that is gone', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });
    update.mockResolvedValue(replacedWith('1.1.0'));
    lockOf(2147483646, MINUTE);

    await runAutoUpdate(autoDeps(installer, marketplace));

    expect(marketplace.lookup).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(existsSync(lockDir())).toBe(false);
  });

  it('takes over a lock nobody has touched for ten minutes, its process alive or not', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });
    update.mockResolvedValue(replacedWith('1.1.0'));
    lockOf(process.pid, 11 * MINUTE);

    await runAutoUpdate(autoDeps(installer, marketplace));

    expect(update).toHaveBeenCalledTimes(1);
    expect(existsSync(lockDir())).toBe(false);
  });

  it('keeps its lock alive while a long run goes on, so that ten minutes do not hand it to another process', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0'), fromMarketplace('github', '2.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0'), github: listing('github', '2.1.0') });
    let pidFileAgeAtSecondUpdate = Number.POSITIVE_INFINITY;
    update.mockImplementation(async (name: string) => {
      if (name === 'twitter') {
        // eleven minutes pass while twitter is replaced — on the lock's file, as another process reads it
        const elevenMinutesAgo = (Date.now() - 11 * MINUTE) / 1000;
        utimesSync(pidFile(), elevenMinutesAgo, elevenMinutesAgo);
        return replacedWith('1.1.0');
      }
      pidFileAgeAtSecondUpdate = Date.now() - statSync(pidFile()).mtimeMs;
      return replacedWith('2.1.0');
    });

    await runAutoUpdate(autoDeps(installer, marketplace, { now: Date.now }));

    expect(update).toHaveBeenCalledTimes(2);
    expect(pidFileAgeAtSecondUpdate).toBeLessThan(MINUTE);
  });

  it('stops at the budget, and stamps the check all the same', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: { hang: 'ignore' } });

    await runAutoUpdate(autoDeps(installer, marketplace, { budgetMs: 30 }));

    expect(update).not.toHaveBeenCalled();
    expect(readUpdateState(dir)).toMatchObject({ lastCheckAt: iso(NOW) });
    expect(existsSync(lockDir())).toBe(false);
  }, 5000);

  it('writes nothing to stdout, and nothing to stderr unless XBROWSER_DEBUG is set', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });
    update.mockResolvedValue(replacedWith('1.1.0'));
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await runAutoUpdate(autoDeps(installer, marketplace));
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();

    // the next day, with the debug switch on: still nothing on stdout, and one line on stderr
    update.mockResolvedValue(replacedWith('1.2.0'));
    marketplace.lookup.mockResolvedValue(listing('twitter', '1.2.0'));
    await runAutoUpdate(autoDeps(installer, marketplace, { env: () => ({ XBROWSER_DEBUG: '1' }), now: () => NOW + 25 * HOUR }));
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0][0])).toContain('twitter');
  });

  it('never throws, and always lets go of its lock', async () => {
    const cases: Array<[string, (installer: ReturnType<typeof fakeInstaller>, marketplace: ReturnType<typeof fakeMarketplace>) => Partial<UpdaterDeps>]> = [
      ['listing what is installed fails', (installed) => { installed.list.mockRejectedValue(new Error('manifest is corrupt')); return {}; }],
      ['an update throws something that is not an error', (installed) => { installed.update.mockRejectedValue('just a string'); return {}; }],
      ['the state file cannot be written', () => ({ stateIo: { read: () => null, write: () => { throw new Error('EACCES'); } } })],
      ['onUpdated throws', () => ({ onUpdated: () => Promise.reject(new Error('daemon is gone')) })],
    ];
    for (const [what, sabotage] of cases) {
      const installed = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
      installed.update.mockResolvedValue(replacedWith('1.1.0'));
      const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });

      await expect(runAutoUpdate(autoDeps(installed.installer, marketplace, sabotage(installed, marketplace))), what).resolves.toBeUndefined();
      // whether the run got as far as the lock or not, none is left behind
      expect(existsSync(lockDir()), what).toBe(false);
    }
  });

  it('records what waits for confirmation, and clears it once updated', async () => {
    const fixtures = [fromMarketplace('twitter', '1.0.0'), fromMarketplace('ok', '1.0.0')];
    const { installer, update } = fakeInstaller(fixtures);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0', THIRD_PARTY), ok: listing('ok', '1.1.0') });
    update.mockImplementation(async (name: string) => {
      if (name === 'twitter') throw gateWantsAPerson();
      return replacedWith('1.1.0');
    });
    const onUpdated = vi.fn();

    await runAutoUpdate(autoDeps(installer, marketplace, { onUpdated }));

    // twitter is on a third-party marketplace: not reviewed, and the gate is not answered for a person
    expect(update.mock.calls.map((call) => [call[0], (call[1] as { reviewed: boolean }).reviewed])).toEqual([['twitter', false], ['ok', true]]);
    expect(readUpdateState(dir)).toMatchObject({
      lastCheckAt: iso(NOW),
      pending: [{ name: 'twitter', version: '1.1.0', marketplace: THIRD_PARTY, since: iso(NOW) }],
      lastRun: { updated: ['ok'], needsConfirmation: ['twitter'], failed: [] },
    });
    expect(onUpdated).toHaveBeenCalledWith(['ok']);

    // the person has confirmed twitter by hand (xbrowser plugin update twitter --yes): it is
    // installed at 1.1.0 now; the next day's look has nothing left waiting
    const { metadata } = fixtures[0].entry;
    fixtures[0].entry.metadata = { ...(metadata as NonNullable<typeof metadata>), version: '1.1.0' };
    if (fixtures[0].recorded) {
      fixtures[0].recorded.version = '1.1.0';
      fixtures[0].recorded.resolved.version = '1.1.0';
    }
    marketplace.lookup.mockImplementation(async (slug: string) => listing(slug, slug === 'twitter' ? '1.1.0' : '1.0.0'));
    await runAutoUpdate(autoDeps(installer, marketplace, { now: () => NOW + 25 * HOUR }));

    expect(update).toHaveBeenCalledTimes(2);
    expect(readUpdateState(dir)).toMatchObject({ lastCheckAt: iso(NOW + 25 * HOUR), pending: [] });
  });

  it('does not download again, day after day, a version that already waits for a person', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0', THIRD_PARTY) });
    const since = iso(NOW - 3 * 25 * HOUR);
    writeFileSync(stateFile(), JSON.stringify({
      lastCheckAt: iso(NOW - 25 * HOUR), pending: [{ name: 'twitter', version: '1.1.0', marketplace: THIRD_PARTY, since }], lastRun: null,
    }));

    await runAutoUpdate(autoDeps(installer, marketplace));

    // the marketplaces were looked at; the package was not fetched and refused a second time
    expect(marketplace.lookup).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(readUpdateState(dir)).toMatchObject({ lastCheckAt: iso(NOW), pending: [{ name: 'twitter', version: '1.1.0', since }] });
  });

  it('tries again when the marketplace lists a newer version than the one waiting', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.2.0', THIRD_PARTY) });
    const since = iso(NOW - 25 * HOUR);
    writeFileSync(stateFile(), JSON.stringify({
      lastCheckAt: iso(NOW - 25 * HOUR), pending: [{ name: 'twitter', version: '1.1.0', marketplace: THIRD_PARTY, since }], lastRun: null,
    }));
    update.mockRejectedValue(gateWantsAPerson());

    await runAutoUpdate(autoDeps(installer, marketplace));

    // tried, refused again: it waits for the newer version now, since when it first waited
    expect(update).toHaveBeenCalledTimes(1);
    expect(readUpdateState(dir)).toMatchObject({
      pending: [{ name: 'twitter', version: '1.2.0', since }],
      lastRun: { updated: [], needsConfirmation: ['twitter'], failed: [] },
    });
  });

  it('keeps what waits for confirmation while the marketplace cannot be reached', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: new Error('fetch failed') });
    writeFileSync(stateFile(), JSON.stringify({ lastCheckAt: iso(NOW - 25 * HOUR), pending: [{ name: 'twitter', version: '1.1.0', since: iso(NOW - 25 * HOUR) }], lastRun: null }));

    await runAutoUpdate(autoDeps(installer, marketplace));

    expect(update).not.toHaveBeenCalled();
    expect(readUpdateState(dir)).toMatchObject({ pending: [{ name: 'twitter', version: '1.1.0' }] });
  });

  it('drops what waited for confirmation once the plugin is current again', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.1.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });
    writeFileSync(stateFile(), JSON.stringify({ lastCheckAt: iso(NOW - 25 * HOUR), pending: [{ name: 'twitter', version: '1.1.0', since: iso(NOW - 25 * HOUR) }], lastRun: null }));

    await runAutoUpdate(autoDeps(installer, marketplace));

    expect(update).not.toHaveBeenCalled();
    expect(readUpdateState(dir)).toMatchObject({ pending: [] });
  });

  it('records a failed update, and leaves the plugin out of what waits for confirmation', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });
    update.mockRejectedValue(new Error('tarball is not a valid tar.gz archive'));

    await runAutoUpdate(autoDeps(installer, marketplace));

    expect(readUpdateState(dir)).toMatchObject({ pending: [], lastRun: { updated: [], needsConfirmation: [], failed: [{ name: 'twitter', message: 'tarball is not a valid tar.gz archive' }] } });
  });

  it('passes the gate streams that are nobody\'s terminal, so it can neither print nor wait for an answer', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '1.0.0')]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '1.1.0') });
    update.mockResolvedValue(replacedWith('1.1.0'));

    await runAutoUpdate(autoDeps(installer, marketplace));

    expect(update).toHaveBeenCalledTimes(1);
    const options = update.mock.calls[0][1] as { io?: { input: { isTTY?: boolean }; output: unknown } };
    expect(options.io).toBeDefined();
    expect(options.io?.input.isTTY).not.toBe(true);
    expect(options.io?.output).not.toBe(process.stderr);
    expect(options.io?.output).not.toBe(process.stdout);
  });
});

// ---- what `xbrowser plugin update` is shown --------------------------------------------------------

describe('runUpdate — the command', () => {
  const commandDeps = (installer: UpdaterInstaller, marketplace: { lookup: ReturnType<typeof vi.fn> }, extra: Partial<UpdaterDeps> = {}): UpdaterDeps => ({
    installer, marketplace, env: noEnv, settings: () => settingsOn, now: () => NOW, ...extra,
  });

  function twitterAndFriends(): ReturnType<typeof fakeInstaller> {
    return fakeInstaller([
      fromMarketplace('twitter', '4.1.4'), fromMarketplace('github', '2.0.0'), fromElsewhere('zhihu', 'git'),
    ]);
  }
  const listings = (): ReturnType<typeof fakeMarketplace> => fakeMarketplace({ twitter: listing('twitter', '4.2.1'), github: listing('github', '2.0.0') });

  it('with nothing named: a look and nothing else — no lock, no state file, no update', async () => {
    const { installer, update } = twitterAndFriends();

    const run = await runUpdate({}, commandDeps(installer, listings()));

    expect(run.results.map((result) => [result.name, result.state, result.outcome])).toEqual([
      ['twitter', 'outdated', undefined], ['github', 'current', undefined], ['zhihu', 'not-from-marketplace', undefined],
    ]);
    expect(run.unknown).toEqual([]);
    expect(run.auto).toEqual({ enabled: true, lastCheckAt: null, pending: [] });
    expect(update).not.toHaveBeenCalled();
    expect(existsSync(lockDir())).toBe(false);
    expect(existsSync(stateFile())).toBe(false);
  });

  it('names: only those are updated, with the versions before and after', async () => {
    const { installer, update } = twitterAndFriends();
    update.mockResolvedValue(replacedWith('4.2.1'));

    const run = await runUpdate({ names: ['twitter'] }, commandDeps(installer, listings()));

    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toBe('twitter');
    expect(run.results.map((result) => [result.name, result.outcome])).toEqual([['twitter', 'updated'], ['github', undefined], ['zhihu', undefined]]);
    expect(run.results[0]).toMatchObject({ installedVersion: '4.1.4', latestVersion: '4.2.1' });
  });

  it('a plugin may be named by the slug it is listed under; it is updated under its directory name', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('tw-dir', '4.1.4', { slug: 'twitter' })]);
    update.mockResolvedValue(replacedWith('4.2.1'));
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '4.2.1') });

    const run = await runUpdate({ names: ['twitter'] }, commandDeps(installer, marketplace));

    expect(run.unknown).toEqual([]);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toBe('tw-dir');
    expect(run.results.map((result) => [result.name, result.outcome])).toEqual([['tw-dir', 'updated']]);
  });

  it('--all: everything that is outdated', async () => {
    const { installer, update } = twitterAndFriends();
    update.mockResolvedValue(replacedWith('4.2.1'));

    const run = await runUpdate({ all: true }, commandDeps(installer, listings()));

    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toBe('twitter');
    expect(run.results.filter((result) => result.outcome === 'updated').map((result) => result.name)).toEqual(['twitter']);
  });

  it('--all with --yes: consent is passed on, and reviewed only for the official listing', async () => {
    const { installer, update } = fakeInstaller([fromMarketplace('twitter', '4.1.4'), fromMarketplace('mirror-only', '1.0.0', { marketplace: THIRD_PARTY })]);
    const marketplace = fakeMarketplace({ twitter: listing('twitter', '4.2.1'), 'mirror-only': listing('mirror-only', '1.1.0', THIRD_PARTY) });
    update.mockResolvedValue(replacedWith('9.9.9'));

    await runUpdate({ all: true, yes: true }, commandDeps(installer, marketplace));

    expect(update.mock.calls.map((call) => [call[0], (call[1] as { reviewed: boolean; yes: boolean }).reviewed, (call[1] as { yes: boolean }).yes])).toEqual([
      ['twitter', true, true],
      ['mirror-only', false, true],
    ]);
  });

  it('a name that is not installed: nothing is applied, and the name is passed back', async () => {
    const { installer, update } = twitterAndFriends();
    update.mockResolvedValue(replacedWith('4.2.1'));

    const run = await runUpdate({ names: ['nope', 'twitter'] }, commandDeps(installer, listings()));

    expect(run.unknown).toEqual(['nope']);
    expect(update).not.toHaveBeenCalled();
    expect(run.results.every((result) => result.outcome === undefined)).toBe(true);
  });

  it('shows the automatic update as it is: off when the setting is off, with its last check and what waits', async () => {
    const { installer } = twitterAndFriends();
    writeFileSync(stateFile(), JSON.stringify({ lastCheckAt: iso(NOW - 3 * HOUR), pending: [{ name: 'twitter', version: '4.2.1', since: iso(NOW - 3 * HOUR) }], lastRun: null }));

    const run = await runUpdate({}, commandDeps(installer, listings(), { settings: () => settingsOff }));

    expect(run.auto).toEqual({
      enabled: false,
      lastCheckAt: iso(NOW - 3 * HOUR),
      pending: [{ name: 'twitter', version: '4.2.1', since: iso(NOW - 3 * HOUR) }],
    });
  });

  it('what waits for confirmation follows the run: refused is added, updated and current are gone', async () => {
    const { installer, update } = twitterAndFriends();
    update.mockImplementation(async (name: string) => {
      if (name === 'twitter') throw gateWantsAPerson();
      return replacedWith('9.9.9');
    });
    writeFileSync(stateFile(), JSON.stringify({
      lastCheckAt: iso(NOW - 3 * HOUR),
      pending: [{ name: 'github', version: '2.1.0', since: iso(NOW - 3 * HOUR) }],
      lastRun: null,
    }));

    const refused = await runUpdate({ all: true }, commandDeps(installer, listings()));
    expect(refused.results.map((result) => result.outcome)).toEqual(['needs-confirmation', undefined, undefined]);
    expect(readUpdateState(dir)).toMatchObject({ pending: [{ name: 'twitter', version: '4.2.1' }] });

    update.mockResolvedValue(replacedWith('4.2.1'));
    await runUpdate({ names: ['twitter'], yes: true }, commandDeps(installer, listings()));
    expect(readUpdateState(dir)).toMatchObject({ pending: [], lastRun: { updated: ['twitter'] } });
  });
});

describe('readUpdateState and pidIsRunning', () => {
  it('a state file that is not there, or cannot be read, is a clean slate', () => {
    expect(readUpdateState(dir)).toEqual({ lastCheckAt: null, pending: [], lastRun: null });
    writeFileSync(stateFile(), '{ not json');
    expect(readUpdateState(dir)).toEqual({ lastCheckAt: null, pending: [], lastRun: null });
  });

  it('reads what was written, pending and the last run included', () => {
    const state = { lastCheckAt: iso(NOW), pending: [{ name: 'twitter', version: '1.1.0', marketplace: OFFICIAL, since: iso(NOW) }], lastRun: { at: iso(NOW), updated: ['ok'], needsConfirmation: ['twitter'], failed: [] } };
    writeFileSync(stateFile(), JSON.stringify(state));

    expect(readUpdateState(dir)).toEqual(state);
  });

  it('a live pid is running; the pid of a process that has exited is not', () => {
    const exited = spawnSync(process.execPath, ['-e', '']);

    expect(pidIsRunning(process.pid)).toBe(true);
    expect(pidIsRunning(exited.pid)).toBe(false);
  });
});
