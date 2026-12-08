import { describe, it, expect } from 'vitest';
import '../../src/commands/index.js';
import { getAllCommands } from '../../src/commands/command-registry.js';
import {
  closestOption,
  collectAllowedOptions,
  findUnknownOptions,
  formatUnknownOptionsError,
} from '../../src/cli/unknown-options.js';

describe('unknown CLI options detection (#579)', () => {
  it('flags unknown options on commands with no parameters schema (title / url)', () => {
    const r = findUnknownOptions('title', { bogus: 1, limitt: 5, session: 's', json: true });
    expect(r.unknownKeys).toEqual(['bogus', 'limitt']);
    expect(r.commandOptions).toEqual([]);
  });

  it('flags options belonging to another command (title --limit 5, click --full-page)', () => {
    expect(findUnknownOptions('title', { limit: 5 }).unknownKeys).toEqual(['limit']);
    expect(findUnknownOptions('click', { 'full-page': true }).unknownKeys).toEqual(['full-page']);
  });

  it('flags misspelled options like screenshot --fullpage and suggests --full-page', () => {
    const r = findUnknownOptions('screenshot', { fullpage: true });
    expect(r.unknownKeys).toEqual(['fullpage']);
    const msg = formatUnknownOptionsError('screenshot', r.unknownKeys, r.commandOptions);
    expect(msg).toContain('--fullpage');
    expect(msg).toContain('did you mean --full-page?');
    expect(msg).toContain('xbrowser screenshot --help');
  });

  it('accepts valid schema keys, kebab spellings, per-command short aliases, and global flags', () => {
    expect(findUnknownOptions('screenshot', { 'full-page': true, o: 'a.png', s: '#app', path: 'b.png', session: 'x', json: true }).unknownKeys).toEqual([]);
    expect(findUnknownOptions('screenshot', { fullPage: true, base64: true }).unknownKeys).toEqual([]);
    expect(findUnknownOptions('click', { s: '#btn', 'click-count': 2, bridge: true }).unknownKeys).toEqual([]);
    expect(findUnknownOptions('fill', { s: '#q', v: 'hi', cloud: true }).unknownKeys).toEqual([]);
    expect(findUnknownOptions('scroll', { amount: 500, distance: 300, s: '#box' }).unknownKeys).toEqual([]);
    expect(findUnknownOptions('search', { e: 'bing', l: 5, f: true, F: 'json', t: 1000, r: 'day', s: 'github.com' }).unknownKeys).toEqual([]);
    expect(findUnknownOptions('snapshot', { limit: 200, selector: '#main', verbose: true, full: true }).unknownKeys).toEqual([]);
    expect(findUnknownOptions('goto', { 'wait-until': 'networkidle', timeout: 5000 }).unknownKeys).toEqual([]);
  });

  it('suggests close typos and avoids bogus suggestions for unrelated flags', () => {
    expect(closestOption('fullpage', ['--full-page', '--type', '--selector'])).toBe('--full-page');
    expect(closestOption('limitt', ['--limit', '--selector', '--depth'])).toBe('--limit');
    expect(closestOption('selectr', ['--selector', '--timeout'])).toBe('--selector');
    expect(closestOption('bogus', ['--selector', '--timeout', '--full-page'])).toBeUndefined();
  });

  it('unwraps ZodEffects (.refine()) schemas such as waitFor and act', () => {
    expect(findUnknownOptions('waitFor', { text: 'Ready', url: '**/done', fn: '() => true', 'poll-interval': 100, 'screen-hash-changed': 'abc', timeout: 500 }).unknownKeys).toEqual([]);
    expect(findUnknownOptions('waitFor', { bogus: 1 }).unknownKeys).toEqual(['bogus']);
    expect(findUnknownOptions('act', { action: 'click', ref: '@e1', selector: '#ok', force: true }).unknownKeys).toEqual([]);
    // 守卫：每个声明了 parameters 的内置命令，拆出来的选项清单都不能为空（防止包一层 refine/default 漏掉）
    for (const cmd of getAllCommands()) {
      if (!cmd.parameters) continue;
      const info = collectAllowedOptions(cmd.name);
      expect(info?.commandOptions.length, `command "${cmd.name}"`).toBeGreaterThan(0);
    }
  });

  it('does not block unregistered commands (left for executor Unknown command)', () => {
    expect(findUnknownOptions('does-not-exist', { whatever: 1 }).unknownKeys).toEqual([]);
  });
});
