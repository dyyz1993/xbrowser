/**
 * Text mode (no --json / --yaml) must still surface warn / error tips on stderr
 * (issue #523). Before: a command such as a cloud `goto` whose login was not carried
 * printed only its data — the warning existed in `--json` (`meta.warnings` + ⚠️) but was
 * invisible in text mode. Info tips stay unprinted in text mode (noise); stdout's data
 * format is unchanged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { tip, type Tip } from '@dyyz1993/xcli-core';

const {
  mockExecuteCommand,
  mockExecuteChain,
  mockIsChainInput,
  mockGetPluginStorage,
  mockCheckPluginLoginRequired,
  mockFindOrCreateBridgeSession,
  mockSaveSessionDiskMeta,
  mockLoadHooks,
  mockAttachDetectAntiBot,
} = vi.hoisted(() => ({
  mockExecuteCommand: vi.fn(),
  mockExecuteChain: vi.fn(),
  mockIsChainInput: vi.fn(),
  mockGetPluginStorage: vi.fn(),
  mockCheckPluginLoginRequired: vi.fn(),
  mockFindOrCreateBridgeSession: vi.fn(),
  mockSaveSessionDiskMeta: vi.fn(),
  mockLoadHooks: vi.fn(),
  mockAttachDetectAntiBot: vi.fn(),
}));

// the real output module: what lands on stdout / stderr is the thing under test
vi.mock('../../src/cli/output.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/output.js')>()),
}));

vi.mock('../../src/cli/chain-output.js', () => ({
  printChainResult: vi.fn(),
  printChainResultBrief: vi.fn(),
}));

vi.mock('../../src/executor.js', () => ({
  executeCommand: mockExecuteCommand,
  executeChain: mockExecuteChain,
  isChainInput: mockIsChainInput,
  getPluginStorage: mockGetPluginStorage,
}));

vi.mock('../../src/client/daemon-client.js', () => ({
  forwardExec: vi.fn().mockResolvedValue(null),
  forwardPluginExec: vi.fn(),
  buildExecRpcParams: vi.fn(),
}));

vi.mock('../../src/utils/plugin-singleton.js', () => ({
  getPluginLoader: vi.fn(),
}));

vi.mock('../../src/plugin/login-guard.js', () => ({
  checkPluginLoginRequired: mockCheckPluginLoginRequired,
}));

vi.mock('../../src/browser.js', () => ({
  findOrRestoreSession: vi.fn(),
  createSession: vi.fn(),
  saveSessionDiskMeta: mockSaveSessionDiskMeta,
}));

vi.mock('../../src/browser/bridge-session.js', () => ({
  findOrCreateBridgeSession: mockFindOrCreateBridgeSession,
}));

vi.mock('../../src/utils/viewer-url.js', () => ({
  buildViewerUrl: vi.fn().mockReturnValue(undefined),
}));

vi.mock('../../src/context.js', () => ({
  attachDetectAntiBot: mockAttachDetectAntiBot,
}));

vi.mock('../../src/hooks/loader.js', () => ({
  loadHooks: mockLoadHooks,
}));

vi.mock('../../src/router/help.js', () => ({
  outputLoginRequired: vi.fn(),
  showCommandHelp: vi.fn(),
}));

import { handleBrowserCommand } from '../../src/cli/browser-routes.js';

const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

const LOGIN_WARNING = 'Login not carried into the cloud session: juejin.cn (no extension connected) — see cloud.logins in `xbrowser session list`';
const COPY_WARNING = 'Chrome could not be read; login carried from the copy kept earlier: github.com';

let out: string[];
let err: string[];

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.XBROWSER_CLOUD;
  delete process.env.XBROWSER_HEADED;
  delete process.env.XBROWSER_BRIDGE;
  process.exitCode = 0;
  mockExecuteCommand.mockResolvedValue({ success: true, data: { title: 'Example Domain', url: 'https://example.com' } });
  mockIsChainInput.mockReturnValue(false);
  mockGetPluginStorage.mockReturnValue({});
  mockCheckPluginLoginRequired.mockResolvedValue({ ok: true });
  mockLoadHooks.mockResolvedValue([]);
  mockAttachDetectAntiBot.mockImplementation(() => {});
  mockFindOrCreateBridgeSession.mockResolvedValue(null);
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.map(String).join(' ')); });
});

afterEach(() => {
  process.exitCode = 0;
  vi.restoreAllMocks();
});

/** run `title` in the given output mode and return stdout / stderr, ANSI stripped */
async function run(mode: string, tips?: Array<Tip | string>): Promise<{ out: string; err: string }> {
  mockExecuteCommand.mockResolvedValue({ success: true, data: { title: 'Example Domain' }, tips });
  out = []; err = [];
  await handleBrowserCommand('title', [], {}, 'work', mode);
  return { out: out.map(strip).join('\n'), err: err.map(strip).join('\n') };
}

describe('text mode prints warn / error tips (issue #523)', () => {
  it('without tips nothing is printed on stderr (baseline)', async () => {
    expect((await run('text')).err).toBe('');
  });

  it('a warn tip reaches stderr with the same ⚠️ prefix as JSON mode', async () => {
    const { out, err } = await run('text', [tip.warn(LOGIN_WARNING)]);
    expect(err).toContain(`⚠️ ${LOGIN_WARNING}`);
    expect(out).toContain('Example Domain');
    expect(process.exitCode).toBe(0);
  });

  it('two warn tips are both printed, in order', async () => {
    const { err } = await run('text', [tip.warn(LOGIN_WARNING), tip.warn(COPY_WARNING)]);
    const lines = err.split('\n').filter((l) => l.includes('⚠️'));
    expect(lines.map((l) => l.replace(/^\s*⚠️\uFE0F?\s*/, '').trim())).toEqual([LOGIN_WARNING, COPY_WARNING]);
  });

  it('an error-level tip is printed too', async () => {
    const { err } = await run('text', [tip.error('selection could not be restored')]);
    expect(err).toContain('⚠️ selection could not be restored');
  });

  it('an info tip prints nothing on stderr', async () => {
    const { out, err } = await run('text', [tip.info('💡 使用 snapshot 命令获取页面快照'), 'a plain string is an info tip']);
    expect(err).toBe('');
    expect(out).toContain('Example Domain');
  });

  it('stdout data is byte-for-byte what it was without tips', async () => {
    const plain = await run('text');
    const warned = await run('text', [tip.warn(LOGIN_WARNING)]);
    expect(warned.out).toBe(plain.out);
  });

  it('a failed command prints the error and its tips', async () => {
    out = []; err = [];
    mockExecuteCommand.mockResolvedValue({ success: false, data: null, message: 'no role "button" matching name "Reset"', tips: [tip.warn('tried aria-label, then text')] });
    await handleBrowserCommand('title', [], {}, 'work', 'text');
    expect(err.join('\n')).toContain('⚠️ tried aria-label, then text');
    expect(err.join('\n')).toContain('no role "button" matching name "Reset"');
    expect(process.exitCode).toBe(1);
  });

  it('--json is unchanged: still one envelope, tips on stderr (regression)', async () => {
    mockExecuteCommand.mockResolvedValue({ success: true, data: { title: 'Example Domain' }, tips: [tip.warn(LOGIN_WARNING)] });
    await handleBrowserCommand('title', [], {}, 'work', 'json');
    const parsed = JSON.parse(out.map(strip).join('\n')) as { meta: { warnings: string[] } };
    expect(parsed.meta.warnings).toEqual([LOGIN_WARNING]);
    expect(err.map(strip).join('\n')).toContain(`⚠️ ${LOGIN_WARNING}`);
  });
});
