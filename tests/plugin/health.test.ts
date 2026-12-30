import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPluginHealth, summarizeRuntime } from '../../src/plugin/health.js';
import { pluginCompatibility } from '../../src/plugin/compatibility.js';
import { formatPluginHealth } from '../../src/cli/plugin-check.js';
import { observePluginCommand, PLUGIN_ERRORS, registerPluginOrigin } from '../../src/plugin/usage.js';
import { readUsage, type UsageEntry } from '../../src/usage/usage.js';
import { FAIL_CODES } from '../../src/fail-codes.js';
import type { InstalledPlugin } from '../../src/plugin/installer.js';

const day = 86_400_000;
const now = Date.now();
const owner = { name: 'catalog', installedVersion: '1.0.0' };
const sample = (overrides: Partial<UsageEntry> = {}): UsageEntry => ({
  ts: now - 1000, kind: 'command', command: 'store search', pluginName: owner.name,
  pluginVersion: owner.installedVersion, success: false, errorClass: PLUGIN_ERRORS.structure, ...overrides,
});
const runtime = (entries: UsageEntry[], installedAt = '') => summarizeRuntime(entries, owner, installedAt, now);

describe('local runtime evidence', () => {
  it('requires three consecutive structural failures of one command within seven days', () => {
    const two = [sample(), sample()];
    expect(runtime(two).state).toBe('failed');
    expect(runtime([sample({ ts: now - 7 * day - 1 }), ...two]).state).toBe('failed');
    expect(runtime([...two, sample({ command: 'store list' })]).state).toBe('failed');
    expect(runtime([...two, sample({ errorClass: PLUGIN_ERRORS.transient }), sample()]).state).toBe('failed');
    const three = [sample({ ts: now - 7 * day }), ...two];
    const success = sample({ ts: now, success: true, errorClass: 'ok' });
    const mixed = runtime([sample({ ...success, command: 'store list' }), ...three]);
    expect(mixed.state).toBe('suspect');
    expect(mixed.commands[0]).toMatchObject({ command: 'store search', consecutiveStructureFailures: 3 });
    expect(runtime([success, ...three])).toMatchObject({
      state: 'success', commands: [{ lastSuccessAt: new Date(now).toISOString(), consecutiveStructureFailures: 0 }],
    });
  });

  it('ignores prior installs, version changes, unversioned events and invalid dates', () => {
    const old = sample();
    expect(runtime([old, old, old], new Date(now).toISOString()).state).toBe('unverified');
    for (const entry of [
      sample({ pluginVersion: '0.9.0' }), sample({ pluginVersion: undefined }), sample({ pluginName: 'other' }),
      sample({ ts: NaN }), sample({ ts: now + 1 }), sample({ ts: now - 91 * day }),
      sample({ command: 'store https://private.invalid/' }), sample({ kind: 'bad-params' }),
    ]) expect(runtime([entry, entry, entry]).state).toBe('unverified');
    expect(runtime([sample({ ts: now - 31 * day, success: true })]).state).toBe('stale');
  });

  it.each([
    [FAIL_CODES.loginWall, 'login'], [PLUGIN_ERRORS.transient, 'transient'], [PLUGIN_ERRORS.human, 'human'],
    [FAIL_CODES.permissionDenied, 'failed'], [FAIL_CODES.unknown, 'failed'],
  ])('keeps %s distinct from repeated site changes', (errorClass, state) => {
    const entry = sample({ errorClass });
    expect(runtime([entry, entry, entry]).state).toBe(state);
  });
});

describe('check installed plugins without loading them', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'xb-check-'));
    vi.stubEnv('XBROWSER_USAGE_DIR', join(root, 'history'));
    vi.stubEnv('XBROWSER_USAGE_TELEMETRY', 'on');
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('network should not be used'); }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });

  function install(name: string, pkg: Record<string, unknown> = {}): InstalledPlugin {
    const path = join(root, name);
    mkdirSync(path);
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...pkg }));
    writeFileSync(join(path, 'index.ts'), 'throw new Error("never execute this plugin")');
    return { id: name, name, path, source: 'marketplace', installedAt: new Date(now - day).toISOString() };
  }

  function fixture(entries: InstalledPlugin[]) {
    const installer = {
      list: vi.fn(async () => entries), getPluginsDir: () => root,
      core: { list: vi.fn(async () => []), update: vi.fn() },
    };
    const lookup = vi.fn(async (slug: string) => ({
      slug, name: slug, version: '2.0.0', marketplace: 'https://plugins.example', status: 'approved',
    }));
    return { installer, marketplace: { lookup } };
  }

  it('checks only the named marketplace plugin, without installing the new version', async () => {
    const deps = fixture([install('a'), install('b')]);
    const report = await checkPluginHealth({ names: ['b', 'b', 'absent'] }, deps);
    expect(report.results).toMatchObject([{ name: 'b', installedVersion: '1.0.0', latestVersion: '2.0.0', update: 'outdated' }]);
    expect(deps.marketplace.lookup.mock.calls.map(args => args[0])).toEqual(['b']);
    expect(deps.installer.core.update).not.toHaveBeenCalled();
    expect(report.unknown).toEqual(['absent']);
    expect(report.attention).toEqual(['b']);
    expect(formatPluginHealth(report)).toContain('1.0.0 → 2.0.0');
    expect(JSON.stringify(report)).not.toContain(root);
  });

  it('keeps comparison failure distinct from a current or broken plugin', async () => {
    const deps = fixture([install('a'), install('b'), install('c')]);
    deps.marketplace.lookup.mockRejectedValueOnce(new Error('HTTP 503'));
    for (const version of ['2.0.0junk', 'v1.0.0']) {
      deps.marketplace.lookup.mockResolvedValueOnce({ name: 'test', slug: 'test', version, status: 'approved', marketplace: '' });
    }
    const report = await checkPluginHealth({}, deps);
    expect(report.results.map(item => item.latestVersion)).toEqual(['', '', '1.0.0']);
    expect(report.results.map(item => item.update)).toEqual(['unavailable', 'unknown', 'current']);
    expect(report.results.map(item => item.runtime.state)).toEqual(['unverified', 'unverified', 'unverified']);
    expect(report.attention).toEqual(['a', 'b']);
  });

  it('runs offline even with invalid local installs and disabled usage', async () => {
    const deps = fixture([install('old', { engines: { xbrowser: '<0.1.0' } }), install('gone'), install('bad')]);
    rmSync(join(root, 'gone', 'index.ts'));
    writeFileSync(join(root, 'bad', 'package.json'), 'incomplete');
    vi.stubEnv('XBROWSER_USAGE_TELEMETRY', 'off');
    const report = await checkPluginHealth({ offline: true }, deps);
    expect(report.results.map(item => item.compatibility.state)).toEqual(['incompatible', 'invalid', 'invalid']);
    expect(report.results.every(item => item.update === 'offline' && item.runtime.state === 'disabled')).toBe(true);
    expect(report.historyEnabled).toBe(false);
    expect(deps.marketplace.lookup).not.toHaveBeenCalled();
    expect(deps.installer.core.list).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'history'))).toBe(false);
  });

  it('reports only constraints the plugin declares', () => {
    expect(pluginCompatibility({}).state).toBe('unspecified');
    const report = pluginCompatibility({
      engines: { node: '>=20', xbrowser: '>=1' }, peerDependencies: { '@dyyz1993/xcli-core': '^0.23' },
    });
    expect(report.state).toBe('compatible');
    expect(report.requirements.map(entry => entry.name)).toEqual(['node', 'xbrowser', '@dyyz1993/xcli-core']);
    expect(pluginCompatibility({ engines: { node: '>=999', xbrowser: 'broken' } }).state).toBe('invalid');
    expect(pluginCompatibility({ peerDependencies: { '@dyyz1993/xcli-core': '' } }).state).toBe('invalid');
    expect(pluginCompatibility({ engines: { node: '<1' } }).state).toBe('incompatible');
  });

  it('distinguishes a failed business check from transport success and broken page structure', async () => {
    const deps = fixture([install('assert')]);
    const site = { name: 'assert' };
    registerPluginOrigin(site, 'assert', '1.0.0');
    for (let i = 0; i < 3; i++) {
      observePluginCommand(site, 'assert')({ success: true, data: { type: 'count', passed: false, actual: 'private-text' } });
    }
    expect((await checkPluginHealth({ offline: true }, deps)).results[0].runtime.state).toBe('condition');
    expect(JSON.stringify(readUsage())).not.toContain('private-text');
    observePluginCommand(site, 'assert')({ success: true, data: { passed: true } });
    expect((await checkPluginHealth({ offline: true }, deps)).results[0].runtime.state).toBe('success');
  });

  it('records once per call, by registered command and package, without the request or response', async () => {
    const site = { name: 'store' };
    registerPluginOrigin(site, owner.name, owner.installedVersion);
    const privateValue = 'private-material';
    const failure = {
      success: false, message: 'selector not found ' + privateValue, data: { code: 'SELECTOR_NOT_FOUND', text: privateValue },
    };
    observePluginCommand({ name: 'store' }, 'search')(failure); // a different site, not installed
    for (let i = 0; i < 3; i++) {
      const record = observePluginCommand(site, 'search');
      record(failure, 'daemon');
      record({ success: true });
    }
    expect(readUsage()).toHaveLength(3);
    expect(JSON.stringify(readUsage())).not.toContain(privateValue);
    const deps = fixture([install(owner.name)]);
    const report = await checkPluginHealth({ offline: true }, deps);
    expect(report.results[0].runtime.state).toBe('suspect');
    expect(report.attention).toEqual([owner.name]);
    observePluginCommand(site, 'search')({ success: true });
    expect((await checkPluginHealth({ offline: true }, deps)).results[0].runtime.state).toBe('success');
    vi.stubEnv('XBROWSER_USAGE_TELEMETRY', 'off');
    observePluginCommand(site, 'search')(failure);
    expect(readUsage()).toHaveLength(4);
    expect((await checkPluginHealth({ offline: true }, deps)).results[0].runtime.commands).toEqual([]);
  });

  it.each([
    [{ data: { code: 'LOGIN_REQUIRED' } }, FAIL_CODES.loginWall],
    [{ data: { code: 'NEEDS_HUMAN' } }, PLUGIN_ERRORS.human],
    [{ message: 'captcha challenge' }, FAIL_CODES.captcha],
    [{ message: 'HTTP 401 Unauthorized' }, FAIL_CODES.loginWall],
    [{ message: 'HTTP 403' }, FAIL_CODES.permissionDenied],
    [{ message: '429 rate limit' }, PLUGIN_ERRORS.transient],
    [{ message: 'selector not found after timeout' }, PLUGIN_ERRORS.transient],
    [{ message: 'missing --selector' }, FAIL_CODES.unknown],
    [{ message: 'no search results' }, FAIL_CODES.unknown],
    [{ data: { code: 'RESPONSE_SCHEMA_MISMATCH' } }, PLUGIN_ERRORS.structure],
    [{ message: '未找到元素' }, PLUGIN_ERRORS.structure],
  ])('classifies final outcomes without storing their text (%o)', (failure, category) => {
    const site = { name: 'store' };
    registerPluginOrigin(site, owner.name, owner.installedVersion);
    observePluginCommand(site, 'search')({ success: false, ...failure });
    expect(readUsage()[0].errorClass).toBe(category);
  });
});
