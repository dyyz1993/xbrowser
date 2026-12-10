import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/version.js', () => ({
  version: '0.4.4',
}));

import { showMainHelp } from '../../src/cli/help.js';

describe('help', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it('should print version in help output', () => {
    showMainHelp();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('0.4.4'));
  });

  it('should print usage section', () => {
    showMainHelp();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
  });

  it('should include session commands', () => {
    showMainHelp();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('session close'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('session list'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('session show'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('session hide'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('overview [--port <n>]'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('cloud status|sessions|release|gc'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('--session'));
  });

  it('should include navigation commands', () => {
    showMainHelp();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('goto <url>'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('open <url>'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('click <selector>'));
  });

  it('should include interaction commands', () => {
    showMainHelp();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('fill <selector>'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('type <selector>'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('press <selector>'));
  });

  it('should include recording commands', () => {
    showMainHelp();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('record start'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('record stop'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('replay <file>'));
  });

  it('should include chain execution examples', () => {
    showMainHelp();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Chain Execution'));
  });

  it('points at xbrowser code for loops and conditions', () => {
    showMainHelp();
    const help = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(help).toContain("xbrowser code '<script>'");
    expect(help).toContain("xb.cli('<any command line>')");
    expect(help).toContain('xbrowser code --help');
  });

  it('points agents at xbrowser skill: the guide that matches this version', () => {
    showMainHelp();
    const help = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(help).toContain('xbrowser skill                    Agent guide for this version');
    expect(help).toContain('skill [name] [--list] [--json]   Print the agent guide, or one of its references');
  });

  it('should include global flags', () => {
    showMainHelp();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('--json'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('--yaml'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('--headed'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('--cdp'));
  });

  it('lists --bridge and --cloud: the two ways to run somewhere other than a self-launched browser (#564)', () => {
    showMainHelp();
    const help = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    const globalFlags = help.slice(help.indexOf('Global Flags:'));
    expect(globalFlags).toContain('--bridge');
    expect(globalFlags).toContain('--cloud');
  });

  it('should include plugin commands', () => {
    showMainHelp();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('plugin install'));
  });

  it('should no longer include daemon commands (removed per AGENTS.md)', () => {
    showMainHelp();
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('daemon start'));
  });
});
