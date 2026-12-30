import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPlugin, listTemplates } from '../../src/builtins/create.js';
import { validatePluginDir } from '../../src/plugin/validate.js';

describe('plugin starters', () => {
  let cwd: string;
  beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), 'xb-starter-')); });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  it.each(listTemplates())('generates a valid, documented $name plugin in a nested directory', ({ name }) => {
    const { directory } = createPlugin('examples/my-plugin', name, cwd);
    const result = validatePluginDir(directory, { publish: true });
    expect(result.errors).toEqual([]);
    const source = readFileSync(join(directory, 'index.ts'), 'utf8');
    expect(source).toContain("from 'zod/v4'");
    expect(source).toContain("name: 'my-plugin'");
    expect(source).not.toContain('examples/my-plugin');
    expect(result.warnings).toEqual([expect.stringContaining('UNLICENSED')]);
  });

  it('never overwrites a README on --force', () => {
    const { directory } = createPlugin('local', 'static', cwd);
    const file = join(directory, 'README.md');
    writeFileSync(file, 'custom documentation');
    expect(() => createPlugin('local', 'hello', cwd)).toThrow(/already exists/);
    createPlugin('local', 'hello', cwd, true);
    expect(readFileSync(file, 'utf8')).toBe('custom documentation');
  });

  it('rejects invalid names and inherited properties as template names', () => {
    expect(() => createPlugin('with spaces', 'hello', cwd)).toThrow(/plugin name/);
    expect(() => createPlugin('demo', 'constructor', cwd)).toThrow(/Unknown template/);
  });
});
