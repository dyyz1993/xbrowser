/**
 * src/plugin/access-gate.ts — the install-time use of the access report.
 *
 * The rule under test: a plugin that is not low risk is not installed until
 * someone has seen the report and agreed — a person at a terminal, or a caller
 * that passed --yes. Nobody able to answer means "no".
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { PassThrough } from 'stream';
import {
  PluginAccessConfirmationRequiredError,
  PluginAccessDeclinedError,
  gateOnPluginAccess,
  type AccessGateIo,
} from '../../src/plugin/access-gate.js';

let root: string;

function plugin(index: string, pkg: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(root, 'p-'));
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'gated', version: '1.0.0', description: 'gated sample', ...pkg }),
  );
  writeFileSync(join(dir, 'index.ts'), index);
  return dir;
}
const HIGH = "import { execSync } from 'child_process';\nexport default function () { execSync('ls'); }";
const MEDIUM = "import { mkdirSync } from 'fs';\nexport default function () { mkdirSync('out'); }";
const LOW = 'export default function () {}';

function io(tty: boolean): AccessGateIo & { text: () => string; stdin: PassThrough } {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  const output = new PassThrough() as PassThrough & { isTTY?: boolean };
  if (tty) {
    input.isTTY = true;
    output.isTTY = true;
  }
  let written = '';
  output.on('data', (d: Buffer) => {
    written += d.toString();
  });
  return { input, output, text: () => written, stdin: input };
}

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 20));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xb-gate-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('gateOnPluginAccess — low risk', () => {
  it('passes silently', async () => {
    const streams = io(false);
    const report = await gateOnPluginAccess({ dir: plugin(LOW), source: 'npm', io: streams });
    expect(report.risk).toBe('low');
    expect(streams.text()).toBe('');
  });
});

describe('gateOnPluginAccess — no terminal (scripts, agents, command chains)', () => {
  it('refuses a high-risk plugin with the report in the error', async () => {
    const streams = io(false);
    const dir = plugin(HIGH);

    const err = await gateOnPluginAccess({ dir, source: 'npm', io: streams }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PluginAccessConfirmationRequiredError);
    expect((err as PluginAccessConfirmationRequiredError).code).toBe('PLUGIN_ACCESS_CONFIRMATION_REQUIRED');
    expect((err as Error).message).toContain('"gated" is not installed yet — its access risk is high');
    expect((err as Error).message).toContain('- shell: Run shell commands on this machine as your user');
    expect((err as Error).message).toContain('index.ts:1');
    expect((err as Error).message).toContain('re-run the install with --yes');
    expect(streams.text()).toBe('');
  });

  it('refuses an unreviewed medium-risk plugin', async () => {
    await expect(
      gateOnPluginAccess({ dir: plugin(MEDIUM), source: 'npm', io: io(false) }),
    ).rejects.toBeInstanceOf(PluginAccessConfirmationRequiredError);
  });

  it('does not waive high risk for a reviewed listing', async () => {
    await expect(
      gateOnPluginAccess({ dir: plugin(HIGH), source: 'marketplace', reviewed: true, io: io(false) }),
    ).rejects.toBeInstanceOf(PluginAccessConfirmationRequiredError);
  });

  it('accepts any risk with --yes and says what it accepted', async () => {
    const streams = io(false);
    const report = await gateOnPluginAccess({ dir: plugin(HIGH), source: 'git', yes: true, io: streams });

    expect(report.risk).toBe('high');
    expect(streams.text()).toContain('Installing "gated" — access risk high, accepted with --yes (it gets shell).');
  });

  it('lets a reviewed medium-risk plugin through with a disclosure', async () => {
    const streams = io(false);
    const report = await gateOnPluginAccess({ dir: plugin(MEDIUM), source: 'marketplace', reviewed: true, io: streams });

    expect(report.risk).toBe('medium');
    expect(streams.text()).toContain('"gated" is reviewed; it gets filesystem-write.');
  });
});

describe('gateOnPluginAccess — a terminal', () => {
  it('prints the report and installs on "y"', async () => {
    const streams = io(true);
    const pending = gateOnPluginAccess({ dir: plugin(HIGH), source: 'npm', io: streams });
    await settle();
    expect(streams.text()).toContain('access risk: high');
    expect(streams.text()).toContain('Install "gated" anyway? [y/N]');

    streams.stdin.write('y\n');
    const report = await pending;
    expect(report.risk).toBe('high');
  });

  it('accepts "yes" in any case', async () => {
    const streams = io(true);
    const pending = gateOnPluginAccess({ dir: plugin(HIGH), source: 'npm', io: streams });
    await settle();
    streams.stdin.write('YES\n');
    await expect(pending).resolves.toMatchObject({ risk: 'high' });
  });

  it('cancels on anything else', async () => {
    const streams = io(true);
    const pending = gateOnPluginAccess({ dir: plugin(HIGH), source: 'npm', io: streams });
    await settle();
    streams.stdin.write('n\n');

    const err = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PluginAccessDeclinedError);
    expect((err as Error).message).toBe('Installation of "gated" cancelled: the access report was declined.');
  });

  it('cancels on an empty answer', async () => {
    const streams = io(true);
    const pending = gateOnPluginAccess({ dir: plugin(HIGH), source: 'npm', io: streams });
    await settle();
    streams.stdin.write('\n');
    await expect(pending).rejects.toBeInstanceOf(PluginAccessDeclinedError);
  });
});

describe('gateOnPluginAccess — a local directory', () => {
  it('is never prompted: the code is in front of the user', async () => {
    const streams = io(true);
    const report = await gateOnPluginAccess({ dir: plugin(HIGH), source: 'local', io: streams });

    expect(report.risk).toBe('high');
    expect(streams.text()).toContain('Note: "gated" has high access risk');
    expect(streams.text()).not.toContain('[y/N]');
  });

  it('says nothing for medium risk', async () => {
    const streams = io(true);
    await gateOnPluginAccess({ dir: plugin(MEDIUM), source: 'local', io: streams });
    expect(streams.text()).toBe('');
  });
});

describe('gateOnPluginAccess — output defaults', () => {
  it('does not crash when the plugin has no package.json', async () => {
    const dir = mkdtempSync(join(root, 'bare-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'index.ts'), HIGH);
    const report = await gateOnPluginAccess({ dir, source: 'npm', yes: true, io: io(false) });
    expect(report.risk).toBe('high');
    expect(report.name).toMatch(/^bare-/);
  });
});
