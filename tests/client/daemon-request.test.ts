import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { daemonRequest, screenshotOutput } from '../../src/utils/daemon-request.js';

describe('output paths across daemon requests', () => {
  it('resolves single screenshots and recordings in the invoking directory', () => {
    const params = { output: 'proof 1/example.png', fullPage: true };
    const exec = JSON.parse(daemonRequest('exec', { command: 'screenshot', params }));
    expect(exec.params.params).toEqual({ output: resolve(params.output), fullPage: true });
    expect(params.output).toBe('proof 1/example.png');
    const record = JSON.parse(daemonRequest('record:stop', { output: 'flow.yaml' }));
    expect(record.params.output).toBe(resolve('flow.yaml'));
  });

  it.each(['chain', 'session:run'])('passes the caller directory without rewriting %s syntax', method => {
    const chain = 'title && screenshot --output "folder with spaces/tour.png"';
    const request = JSON.parse(daemonRequest(method, { chain }));
    expect(request.params).toEqual({ chain, outputDir: process.cwd() });
    expect(screenshotOutput('screenshot', { output: 'tour.png' }, resolve('other'))).toEqual({ output: resolve('other/tour.png') });
    const absolute = resolve('tour.png');
    expect(screenshotOutput('screenshot', { output: absolute }, resolve('other'))).toEqual({ output: absolute });
  });

  it('preserves defaults, other commands and plugin arguments', () => {
    for (const params of [{ command: 'screenshot', params: { base64: true } }, { command: 'scrape', params: { output: 'text' } }]) {
      expect(JSON.parse(daemonRequest('exec', params)).params).toEqual(params);
    }
    const plugin = { command: 'plugin.run', params: { output: 'abc' } };
    expect(JSON.parse(daemonRequest('plugin:exec', plugin)).params).toEqual(plugin);
    expect(JSON.parse(daemonRequest('chain', { chain: 'title && url' })).params).toEqual({ chain: 'title && url' });
  });
});
