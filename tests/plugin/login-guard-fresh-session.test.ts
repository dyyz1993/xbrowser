import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/daemon/daemon.js', () => ({
  getDaemonProcessStatus: vi.fn(() => ({ running: true, pid: 1234, port: 9333, info: null })),
  getDaemonConfig: vi.fn(() => ({ basePort: 9224 })),
}));

import { checkPluginLoginRequired } from '../../src/plugin/login-guard.js';

/** about:blank 页：新建会话的初始状态，url() 不含站点域 */
function blankPage() {
  return {
    url: vi.fn(() => 'about:blank'),
    goto: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn(),
  };
}

describe('fresh-session login probe navigates to the site first (#568)', () => {
  it('navigates to the site url and re-probes before declaring LOGIN_REQUIRED', async () => {
    const page = blankPage();
    const isLogin = vi.fn()
      .mockResolvedValueOnce(false)   // 第一遍：about:blank 上看当前页 → false
      .mockResolvedValueOnce(true);   // 导航到站点域后 → 登录态有效

    const result = await checkPluginLoginRequired({
      site: {
        name: 'twitter',
        url: 'https://x.com',
        // isLogin 走 config.isLogin 通道（guard 的第一优先级探测），类型上声明为任意站点配置
        config: { requiresLogin: true, isLogin } as never,
      },
      command: { name: 'replies' },
      commandName: 'replies',
      ctx: { page },
      page: page as never,
      sessionName: 'demo',
    });

    expect(result.ok).toBe(true);
    expect(page.goto).toHaveBeenCalledWith('https://x.com', expect.objectContaining({ waitUntil: 'domcontentloaded' }));
    expect(isLogin).toHaveBeenCalledTimes(2);
  });

  it('still reports LOGIN_REQUIRED when the re-probe is also negative', async () => {
    const page = blankPage();
    const isLogin = vi.fn().mockResolvedValue(false);

    const result = await checkPluginLoginRequired({
      site: {
        name: 'twitter',
        url: 'https://x.com',
        // isLogin 走 config.isLogin 通道（guard 的第一优先级探测），类型上声明为任意站点配置
        config: { requiresLogin: true, isLogin } as never,
      },
      command: { name: 'replies' },
      commandName: 'replies',
      ctx: { page },
      page: page as never,
      sessionName: 'demo',
    });

    expect(result.ok).toBe(false);
    expect(result.data?.code).toBe('LOGIN_REQUIRED');
    expect(isLogin).toHaveBeenCalledTimes(2);
  });

  it('does not navigate when the page is already on the site origin', async () => {
    const page = {
      url: vi.fn(() => 'https://x.com/home'),
      goto: vi.fn(),
    };
    const isLogin = vi.fn().mockResolvedValue(false);

    const result = await checkPluginLoginRequired({
      site: {
        name: 'twitter',
        url: 'https://x.com',
        // isLogin 走 config.isLogin 通道（guard 的第一优先级探测），类型上声明为任意站点配置
        config: { requiresLogin: true, isLogin } as never,
      },
      command: { name: 'replies' },
      commandName: 'replies',
      ctx: { page },
      page: page as never,
      sessionName: 'demo',
    });

    expect(result.ok).toBe(false);
    expect(page.goto).not.toHaveBeenCalled();
    expect(isLogin).toHaveBeenCalledTimes(1);
  });

  it('keeps the original behavior when the site has no url to navigate to', async () => {
    const page = blankPage();
    const isLogin = vi.fn().mockResolvedValue(false);

    const result = await checkPluginLoginRequired({
      site: {
        name: 'twitter',
        config: { requiresLogin: true, isLogin } as never,
      },
      command: { name: 'replies' },
      commandName: 'replies',
      ctx: { page },
      page: page as never,
      sessionName: 'demo',
    });

    expect(result.ok).toBe(false);
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('the generic loginConfig probe gets the same navigate-first treatment', async () => {
    // 页面导航到站点后，detectLoginFromPage 的 evaluate 读到已登录标记
    const page = blankPage();
    page.goto.mockImplementation(async () => {
      // 导航后 url 变成站点首页（不再是 /login）
      (page.url as ReturnType<typeof vi.fn>).mockReturnValue('https://example.com/feed');
    });
    // 第一次探测：about:blank → unknown（无标记）；导航后：读到 loggedInSelectors 命中
    page.evaluate
      .mockResolvedValueOnce({ loggedIn: false, loggedOut: false })
      .mockResolvedValueOnce({ loggedIn: true, loggedOut: false });

    const result = await checkPluginLoginRequired({
      site: {
        name: 'example',
        url: 'https://example.com',
        config: {
          requiresLogin: true,
          loginConfig: { loggedInSelectors: ['[data-testid="avatar"]'] },
        },
      },
      command: { name: 'timeline' },
      commandName: 'timeline',
      ctx: { page },
      page: page as never,
      sessionName: 'demo',
    });

    expect(result.ok).toBe(true);
  });
});
