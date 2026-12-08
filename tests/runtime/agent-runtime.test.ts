import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page } from '../../src/browser-shim.js';
import {
  actOnPage,
  buildSelectorMap,
  formatObservationCompact,
  observePage,
  omittedTargetsNotice,
  waitForPage,
} from '../../src/runtime/agent-runtime.js';
import { clearAllRefs } from '../../src/runtime/ref-store.js';

describe('agent runtime', () => {
  beforeEach(() => {
    clearAllRefs();
  });

  it('observePage assigns session-scoped refs to structured targets', async () => {
    const page = {
      title: vi.fn().mockResolvedValue('Example'),
      url: vi.fn().mockReturnValue('https://example.com'),
      evaluate: vi.fn().mockResolvedValue({
        screenHash: 'abc123',
        more: 0,
        targets: [
          {
            selector: '#submit',
            role: 'button',
            name: 'Submit',
            tag: 'button',
            enabled: true,
            editable: false,
          },
        ],
      }),
    } as unknown as Page;

    const observation = await observePage(page, 'session-1');

    expect(observation).toEqual(expect.objectContaining({
      url: 'https://example.com',
      title: 'Example',
      screenHash: 'abc123',
    }));
    expect(observation.targets[0]).toEqual(expect.objectContaining({
      ref: 'e1',
      selector: '#submit',
      role: 'button',
      name: 'Submit',
    }));
    // 字段精简：box/actions/visible/timestamp 不应出现在输出中（详见 docs/snapshot-benchmark.md）
    expect(observation.targets[0]).not.toHaveProperty('box');
    expect(observation.targets[0]).not.toHaveProperty('actions');
    expect(observation.targets[0]).not.toHaveProperty('visible');
    expect(observation).not.toHaveProperty('timestamp');
  });

  it('formats compact observation output with selector map', async () => {
    const observation = {
      url: 'https://example.com/login',
      title: 'Login',
      screenHash: 'abc123',
      targets: [
        {
          ref: 'e1',
          selector: '#email',
          role: 'textbox',
          name: 'Email',
          tag: 'input',
          enabled: true,
          editable: true,
        },
        {
          ref: 'e2',
          selector: 'button[type="submit"]',
          role: 'button',
          name: 'Sign In',
          tag: 'button',
          enabled: false,
          editable: false,
        },
      ],
    };

    expect(buildSelectorMap(observation)).toEqual({
      e1: '#email',
      e2: 'button[type="submit"]',
    });
    expect(formatObservationCompact(observation, { selectors: true })).toContain('@e1 [textbox editable] "Email"');
    expect(formatObservationCompact(observation, { selectors: true })).toContain('@e2 [button disabled] "Sign In"');
    expect(formatObservationCompact(observation, { selectors: true })).toContain('e1: #email | e2: button[type="submit"]');
  });

  it('observePage sends the limit and the root selector to the page and reports how many targets there are in all (#580)', async () => {
    const page = {
      title: vi.fn().mockResolvedValue('Example'),
      url: vi.fn().mockReturnValue('https://example.com'),
      evaluate: vi.fn().mockResolvedValue({
        screenHash: 'abc123',
        more: 810,
        targets: [
          { selector: '#a', role: 'button', name: 'A', tag: 'button', enabled: true, editable: false },
        ],
      }),
    } as unknown as Page;

    const observation = await observePage(page, 'session-1', { limit: 1000, root: '#main' });

    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), { includeHidden: false, limit: 1000, root: '#main' });
    expect(observation.targets).toHaveLength(1);
    // 列出的 1 个 + 没列的 810 个
    expect(observation.total).toBe(811);
  });

  it('observePage defaults to 80 targets on the whole page', async () => {
    const page = {
      title: vi.fn().mockResolvedValue('Example'),
      url: vi.fn().mockReturnValue('https://example.com'),
      evaluate: vi.fn().mockResolvedValue({ screenHash: 'abc123', targets: [], more: 0 }),
    } as unknown as Page;

    const observation = await observePage(page, 'session-1');

    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), { includeHidden: false, limit: 80, root: undefined });
    expect(observation.total).toBe(0);
  });

  it('observePage fails loudly when the root selector is not on the page', async () => {
    const page = {
      title: vi.fn().mockResolvedValue('Example'),
      url: vi.fn().mockReturnValue('https://example.com'),
      evaluate: vi.fn().mockResolvedValue({ screenHash: 'abc123', targets: [], more: 0, rootMissing: true }),
    } as unknown as Page;

    // 不悄悄退回整页：agent 要的是某个子树，给整页会让人以为没找到的元素不存在
    await expect(observePage(page, 'session-1', { root: '#nope' })).rejects.toThrow('Element not found: #nope');
  });

  it('compact output ends with how many targets are left out and how to get them (#580)', () => {
    const target = (ref: string) => ({ ref, selector: `#${ref}`, role: 'button', name: ref, tag: 'button', enabled: true, editable: false });
    const base = { url: 'https://example.com', title: 'Big', screenHash: 'abc123' };

    const cut = formatObservationCompact(
      { ...base, total: 811, targets: [target('e1'), target('e2')] },
      { moreHint: 'snapshot --limit 811 lists them all' },
    );
    expect(cut.split('\n').at(-1)).toBe('(Only the first 2 of 811 targets are listed: snapshot --limit 811 lists them all)');

    // 都列全了（或者没有 total）就没有这一行
    expect(formatObservationCompact({ ...base, total: 2, targets: [target('e1'), target('e2')] })).not.toContain('not listed');
    expect(formatObservationCompact({ ...base, targets: [target('e1')] })).not.toContain('not listed');
    expect(omittedTargetsNotice({ ...base, total: 3, targets: [target('e1')] }, 'raise --limit')).toBe(
      'Only the first 1 of 3 targets are listed: raise --limit',
    );
    expect(omittedTargetsNotice({ ...base, total: 1, targets: [target('e1')] }, 'raise --limit')).toBeUndefined();
  });

  it('actOnPage resolves a ref captured by observePage', async () => {
    const locatorClick = vi.fn().mockResolvedValue(undefined);
    const locatorFirst = vi.fn().mockReturnValue({ click: locatorClick });
    const page = {
      title: vi.fn().mockResolvedValue('Example'),
      url: vi.fn().mockReturnValue('https://example.com'),
      evaluate: vi.fn()
        .mockResolvedValueOnce({
          screenHash: 'abc123',
          more: 0,
          targets: [
            {
              selector: '#submit',
              role: 'button',
              name: 'Submit',
              tag: 'button',
              enabled: true,
              editable: false,
            },
          ],
        })
        .mockResolvedValueOnce('abc123')
        .mockResolvedValueOnce({ ok: true }),
      locator: vi.fn().mockReturnValue({ first: locatorFirst }),
    } as unknown as Page;

    await observePage(page, 'session-1');
    const result = await actOnPage(page, 'session-1', { action: 'click', ref: 'e1' });

    expect(result.success).toBe(true);
    expect(result.selector).toBe('#submit');
    expect(page.locator).toHaveBeenCalledWith('#submit');
    expect(locatorClick).toHaveBeenCalledWith({ timeout: 10000, force: false });
  });

  it('uses the default ref session when session id is omitted', async () => {
    const locatorClick = vi.fn().mockResolvedValue(undefined);
    const locatorFirst = vi.fn().mockReturnValue({ click: locatorClick });
    const page = {
      title: vi.fn().mockResolvedValue('Example'),
      url: vi.fn().mockReturnValue('https://example.com'),
      evaluate: vi.fn()
        .mockResolvedValueOnce({
          screenHash: 'default-hash',
          more: 0,
          targets: [
            {
              selector: '#default-submit',
              role: 'button',
              name: 'Submit',
              tag: 'button',
              enabled: true,
              editable: false,
            },
          ],
        })
        .mockResolvedValueOnce('default-hash')
        .mockResolvedValueOnce({ ok: true }),
      locator: vi.fn().mockReturnValue({ first: locatorFirst }),
    } as unknown as Page;

    await observePage(page, undefined);
    const result = await actOnPage(page, undefined, { action: 'click', ref: '@e1' });

    expect(result.success).toBe(true);
    expect(result.selector).toBe('#default-submit');
    expect(result.ref).toBe('e1');
  });

  it('actOnPage returns an actionable failure for hidden targets', async () => {
    const page = {
      evaluate: vi.fn()
        .mockResolvedValueOnce('abc123')
        .mockResolvedValueOnce({ ok: false, reason: 'not_visible' }),
    } as unknown as Page;

    const result = await actOnPage(page, 'session-1', {
      action: 'click',
      selector: '#hidden',
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      reason: 'not_visible',
      message: 'Target is not actionable: not_visible',
    }));
  });

  it('waitForPage waits for selector state', async () => {
    const waitFor = vi.fn().mockResolvedValue(undefined);
    const page = {
      locator: vi.fn().mockReturnValue({
        first: vi.fn().mockReturnValue({ waitFor }),
      }),
    } as unknown as Page;

    const result = await waitForPage(page, { selector: '#done', state: 'visible', timeout: 100 });

    expect(result.success).toBe(true);
    expect(result.matched).toBe('selector');
    expect(page.locator).toHaveBeenCalledWith('#done');
    expect(waitFor).toHaveBeenCalledWith({ state: 'visible', timeout: 100 });
  });

  it('waitForPage waits for text', async () => {
    const waitFor = vi.fn().mockResolvedValue(undefined);
    const page = {
      getByText: vi.fn().mockReturnValue({
        first: vi.fn().mockReturnValue({ waitFor }),
      }),
    } as unknown as Page;

    const result = await waitForPage(page, { text: 'Success', timeout: 100 });

    expect(result.success).toBe(true);
    expect(result.matched).toBe('text');
    expect(page.getByText).toHaveBeenCalledWith('Success');
  });

  it('waitForPage waits for a URL glob', async () => {
    const page = {
      url: vi.fn().mockReturnValue('https://example.com/dashboard'),
    } as unknown as Page;

    const result = await waitForPage(page, { url: '**/dashboard', timeout: 100 });

    expect(result.success).toBe(true);
    expect(result.matched).toBe('url');
  });

  it('waitForPage detects screen hash changes', async () => {
    const page = {
      evaluate: vi.fn()
        .mockResolvedValueOnce('old-hash')
        .mockResolvedValueOnce('new-hash'),
    } as unknown as Page;

    const result = await waitForPage(page, {
      screenHashChanged: 'old-hash',
      timeout: 100,
      pollInterval: 1,
    });

    expect(result.success).toBe(true);
    expect(result.matched).toBe('screenHashChanged');
    expect(result.screenHash).toBe('new-hash');
  });

  // #578: 以前把 { timeout } 传在第三个位置，opts 是 undefined，导致 --timeout 恒被忽略
  it('waitForPage passes { timeout } as opts (second arg) to page.waitForFunction (#578)', async () => {
    const waitForFunction = vi.fn().mockResolvedValue(true);
    const page = { waitForFunction } as unknown as Page;

    const result = await waitForPage(page, { fn: '() => true', timeout: 450 });

    expect(result.success).toBe(true);
    expect(result.matched).toBe('fn');
    expect(waitForFunction).toHaveBeenCalledWith('() => true', { timeout: 450 });
  });

  it('waitForPage returns success: false when text, url, or fn times out (#578)', async () => {
    const textPage = {
      getByText: vi.fn().mockReturnValue({
        first: vi.fn().mockReturnValue({
          waitFor: vi.fn().mockRejectedValue(new Error('Timeout waiting for visible element')),
        }),
      }),
    } as unknown as Page;
    const textRes = await waitForPage(textPage, { text: 'Never', timeout: 50 });
    expect(textRes.success).toBe(false);
    expect(textRes.matched).toBe('text');
    expect(textRes.message).toContain('Timeout');

    const urlPage = { url: vi.fn().mockReturnValue('https://example.com/other') } as unknown as Page;
    const urlRes = await waitForPage(urlPage, { url: '**/target', timeout: 30, pollInterval: 10 });
    expect(urlRes.success).toBe(false);
    expect(urlRes.matched).toBe('url');
    expect(urlRes.message).toContain('**/target');

    const fnPage = {
      waitForFunction: vi.fn().mockRejectedValue(new Error('waitForFunction timeout after 50ms')),
    } as unknown as Page;
    const fnRes = await waitForPage(fnPage, { fn: 'false', timeout: 50 });
    expect(fnRes.success).toBe(false);
    expect(fnRes.matched).toBe('fn');
    expect(fnRes.message).toContain('timeout');
  });
});
