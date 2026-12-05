import { tipsMessages } from './_tips-helper.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as cheerio from 'cheerio';
import plugin from '../../.xcli/plugins/juejin/index.ts';
import { HumanWaitRequiredError } from '../../src/plugin/human-wait.js';
import { checkPluginLoginRequired } from '../../src/plugin/login-guard.js';

import { __setHumanizeSleeperForTests } from '../../.xcli/plugins/shared/humanize.js';

// P1-4: instant sleeper so humanized pacing doesn't burn wall-clock in unit tests.
beforeEach(() => { __setHumanizeSleeperForTests(async () => {}); });
afterEach(() => { __setHumanizeSleeperForTests(); });




const mockSite = { command: vi.fn(), login: vi.fn(), logout: vi.fn() };
const mockXCLI = { createSite: vi.fn(() => mockSite) };

function getHandler(name: string): Function {
  const call = mockSite.command.mock.calls.find((c: unknown[]) => c[0] === name);
  return call![1].handler;
}

function createMockPage(options: Partial<{
  url: string;
  titleValue: string;
  titleVisible: boolean;
  titleReadOverride: string | null;
  editorMode: 'codemirror' | 'field' | 'none';
  editorVisible: boolean;
  bodyValue: string;
  writeResultLen: number | null;
  failBodyWrite: boolean;
  keystrokesDropped: boolean;
  pressError: string | null;
  publishVisible: boolean;
}> = {}) {
  // 有状态 mock（oschina.test.ts 同款思路）：标题/正文是可读写的存储，
  // pressSequentially/insertText 按真实驱动的「追加」语义写入——
  // 这样「重试叠加输入」在测试里可直接观测（ERR-20261022-002）。
  const s = {
    url: 'https://juejin.cn/editor/drafts/new',
    titleValue: '',
    titleVisible: false,
    titleReadOverride: null as string | null,
    editorMode: 'codemirror' as 'codemirror' | 'field' | 'none',
    editorVisible: true,
    bodyValue: '',
    writeResultLen: null as number | null,
    failBodyWrite: false,
    keystrokesDropped: false,
    pressError: null as string | null,
    publishVisible: false,
    ...options,
  };
  const titlePresses: string[] = [];
  const bodyInserts: string[] = [];
  const page = {
    state: s,
    titlePresses,
    bodyInserts,
    goto: vi.fn(async () => undefined),
    waitForTimeout: vi.fn(async () => undefined),
    waitForLoadState: vi.fn(async () => undefined),
    evaluate: vi.fn((expr: unknown, _arg?: unknown): Promise<unknown> => {
      if (typeof expr === 'function') {
        // humanize 鼠标起点等 function 形式：默认返回视口中心
        return Promise.resolve({ x: 640, y: 360 });
      }
      const e = String(expr);
      // 标题当前值读取（fillInputIdempotent 的 readInputValue）
      if (e.includes('typeof el.value') && e.includes('输入文章标题')) {
        return Promise.resolve(s.titleReadOverride ?? s.titleValue);
      }
      // 标签当前值读取
      if (e.includes('typeof el.value') && e.includes('tag-input')) {
        return Promise.resolve('');
      }
      // 全选已有正文（selectAll 后 insertText 写在选区上 = 替换）——
      // 必须先于「正文状态读取」判断：两段表达式都含 contenteditable
      if (e.includes("execCommand('selectAll')")) {
        if (s.editorMode === 'field' && s.bodyValue !== '') {
          (s as { fieldSelected?: boolean }).fieldSelected = true;
        }
        return Promise.resolve('selected');
      }
      // 正文写入（CodeMirror.setValue 整体替换 + 回读长度）
      if (e.includes('CodeMirror.setValue')) {
        if (s.failBodyWrite) return Promise.reject(new Error('正文写入超时'));
        if (s.editorMode !== 'codemirror') {
          return Promise.resolve(JSON.stringify({ mode: 'none', len: 0 }));
        }
        const m = e.match(/var md = ("(?:[^"\\]|\\.)*");/);
        const md = m ? (JSON.parse(m[1]) as string) : '';
        s.bodyValue = md;
        return Promise.resolve(
          JSON.stringify({ mode: 'codemirror', len: s.writeResultLen ?? md.length }),
        );
      }
      // 正文当前状态读取（readEditorState）
      if (e.includes('CodeMirror.getValue') || e.includes('contenteditable')) {
        if (s.editorMode === 'codemirror') {
          return Promise.resolve(JSON.stringify({ mode: 'codemirror', text: s.bodyValue }));
        }
        if (s.editorMode === 'field') {
          return Promise.resolve(JSON.stringify({ mode: 'field', text: s.bodyValue }));
        }
        return Promise.resolve(JSON.stringify({ mode: 'none', text: null }));
      }
      return Promise.resolve(undefined);
    }),
    locator: vi.fn((sel: string) => ({
      first: vi.fn(() => ({
        isVisible: vi.fn((): Promise<boolean> => {
          if (sel.includes('输入文章标题') || sel.includes('title')) return Promise.resolve(s.titleVisible);
          if (sel.includes('CodeMirror') || sel.includes('editor')) return Promise.resolve(s.editorVisible);
          if (s.publishVisible && sel.includes('发布')) return Promise.resolve(true);
          return Promise.resolve(false);
        }),
        click: vi.fn(async () => undefined),
        fill: vi.fn(async (v: string) => {
          // fill 是替换语义：'' 清空（selectAll + 替换），有值则整体写入
          if (sel.includes('输入文章标题') || sel.includes('title')) {
            s.titleValue = v;
          }
        }),
        focus: vi.fn(async () => undefined),
        pressSequentially: vi.fn(async (ch: string) => {
          if (s.keystrokesDropped) {
            // bridge 输入门（扩展 ≥1.5.5）：页面不可见时第一个按键就报错，一个字都不落地
            return Promise.reject(new Error(
              '[bridge-session] cdp Input.dispatchKeyEvent 失败: [bridge-input] 页面不可见（outerWidth=0：tab 在后台，或窗口最小化 / 被完全遮挡）: Chrome drops mouse clicks and key events on this tab',
            ));
          }
          if (s.pressError) return Promise.reject(new Error(s.pressError));
          // 真实驱动语义：pressSequentially 在光标处追加
          titlePresses.push(ch);
          s.titleValue += ch;
        }),
        evaluate: vi.fn(async () => undefined),
        boundingBox: vi.fn(async () => null),
      })),
      filter: vi.fn(() => ({ count: vi.fn(async () => 0) })),
    })),
    fill: vi.fn(),
    click: vi.fn(),
    url: vi.fn(() => s.url),
    keyboard: {
      insertText: vi.fn(async (t: string) => {
        bodyInserts.push(t);
        const st = s as unknown as { fieldSelected?: boolean };
        if (st.fieldSelected) {
          s.bodyValue = t; // 选区上插入 = 替换
          st.fieldSelected = false;
        } else {
          s.bodyValue += t; // 光标处插入 = 追加（缺陷语义）
        }
      }),
      press: vi.fn(async () => undefined),
    },
    mouse: { wheel: vi.fn(() => Promise.resolve()), move: vi.fn(() => Promise.resolve()) },
    close: vi.fn(),
    $: vi.fn(),
    viewportSize: vi.fn(() => ({ width: 1280, height: 720 })),
  };
  return page;
}

function createMockCtx(page?: ReturnType<typeof createMockPage>) {
  return {
    page,
    waitForHuman: vi.fn(() => Promise.resolve({ solved: true })),
    storage: { set: vi.fn(), get: vi.fn(() => null), delete: vi.fn(), keys: vi.fn(() => []), clear: vi.fn() },
  };
}

const ALL_COMMANDS = ['login', 'publish', 'draft', 'upload-image', 'update-profile', 'fetch-articles'];

describe('juejin plugin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    plugin(mockXCLI as unknown as Parameters<typeof plugin>[0]);
  });

  it('should create site with name juejin', () => {
    expect(mockXCLI.createSite).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'juejin' })
    );
  });

  it('should create site with correct url', () => {
    expect(mockXCLI.createSite).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://juejin.cn' })
    );
  });

  it('should register 6 commands', () => {
    expect(mockSite.command).toHaveBeenCalledTimes(6);
  });

  it('should register expected command names', () => {
    const names = mockSite.command.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(names).toEqual(ALL_COMMANDS);
  });

  it('each command should have description, scope, parameters, and handler', () => {
    for (const call of mockSite.command.mock.calls) {
      const config = call[1] as Record<string, unknown>;
      expect(config).toHaveProperty('description');
      expect(config).toHaveProperty('scope');
      expect(config).toHaveProperty('parameters');
      expect(config).toHaveProperty('handler');
      expect(typeof config.handler).toBe('function');
    }
  });

  it('should register login and logout handlers', () => {
    expect(mockSite.login).toHaveBeenCalledTimes(1);
    expect(mockSite.logout).toHaveBeenCalledTimes(1);
  });

  describe('login command', () => {
    it('should throw when no page in context', async () => {
      const handler = getHandler('login');
      await expect(handler({}, { storage: { set: vi.fn() } })).rejects.toThrow('需要浏览器页面');
    });

    function loggedInPage() {
      const page = createMockPage();
      page.state.url = 'https://juejin.cn/';
      page.locator = vi.fn(() => ({
        first: vi.fn(() => ({
          isVisible: vi.fn(() => Promise.resolve(true)),
          click: vi.fn(() => Promise.resolve()),
          fill: vi.fn(() => Promise.resolve()),
        })),
        filter: vi.fn(() => ({ count: vi.fn(async () => 0) })),
      }));
      return page;
    }

    it('resolves without handing off when Juejin is already logged in', async () => {
      const handler = getHandler('login');
      const page = loggedInPage();
      const ctx = createMockCtx(page);
      const result = await handler({}, ctx);
      expect(result.data).toEqual({ loggedIn: true, url: 'https://juejin.cn/' });
      expect(tipsMessages(result.tips).some((t: string) => t.includes('已是登录状态'))).toBe(true);
      expect(ctx.waitForHuman).not.toHaveBeenCalled();
      expect(page.goto).toHaveBeenCalledTimes(1);
      expect(page.goto).toHaveBeenCalledWith(
        'https://juejin.cn/',
        expect.objectContaining({ waitUntil: 'domcontentloaded' })
      );
      expect(ctx.storage.set).toHaveBeenCalledWith(
        'juejin_login',
        expect.objectContaining({ loggedIn: true })
      );
    });

    it('opens the login page and rejects with NEEDS_HUMAN when logged out', async () => {
      const handler = getHandler('login');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      ctx.waitForHuman = vi.fn(() =>
        Promise.reject(new HumanWaitRequiredError('需要人工协助', '完成掘金登录')));
      await expect(handler({}, ctx)).rejects.toBeInstanceOf(HumanWaitRequiredError);
      expect(page.goto.mock.calls.map((c: unknown[]) => c[0])).toEqual([
        'https://juejin.cn/',
        'https://juejin.cn/login',
      ]);
      expect(ctx.waitForHuman).toHaveBeenCalledWith(
        expect.objectContaining({ reason: expect.stringContaining('掘金') })
      );
      expect(ctx.storage.set).not.toHaveBeenCalled();
    });

    it('refuses to store login state when a returned handoff still has no session', async () => {
      const handler = getHandler('login');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      await expect(handler({}, ctx)).rejects.toThrow('仍未检测到登录态');
      expect(page.goto.mock.calls.map((c: unknown[]) => c[0])).toEqual([
        'https://juejin.cn/',
        'https://juejin.cn/login',
        'https://juejin.cn/',
      ]);
      expect(ctx.storage.set).not.toHaveBeenCalled();
    });

    it('should return success tip when logged in', async () => {
      const handler = getHandler('login');
      const page = loggedInPage();
      let checkCount = 0;
      page.locator = vi.fn(() => ({
        first: vi.fn(() => ({
          isVisible: vi.fn(() => Promise.resolve(++checkCount >= 2)),
          click: vi.fn(() => Promise.resolve()),
          fill: vi.fn(() => Promise.resolve()),
        })),
        filter: vi.fn(() => ({ count: vi.fn(async () => 0) })),
      }));
      const ctx = createMockCtx(page);
      const result = await handler({}, ctx);
      expect(result.data.loggedIn).toBe(true);
      const tips = tipsMessages(result.tips);
      expect(tips.some((t: string) => t.includes('掘金登录成功'))).toBe(true);
    });
  });

  describe('publish command', () => {
    it('should throw when no page in context', async () => {
      const handler = getHandler('publish');
      await expect(handler({ title: 'T', content: 'C' }, { storage: { set: vi.fn() } })).rejects.toThrow('需要浏览器页面');
    });

    it('should navigate to editor page', async () => {
      const handler = getHandler('publish');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      await handler({ title: 'My Guide', content: '# Hello' }, ctx);
      expect(page.goto).toHaveBeenCalledWith(
        'https://juejin.cn/editor/drafts/new',
        expect.objectContaining({ waitUntil: 'domcontentloaded' })
      );
    }, 15000);

    it('should return fail when neither content nor file provided', async () => {
      const handler = getHandler('publish');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      const result = await handler({ title: 'T' }, ctx);
      expect(result.success).toBe(false);
      expect(result.message).toContain('必须提供');
    });

    it('should return title and tags in data on success', async () => {
      const handler = getHandler('publish');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      const result = await handler({ title: 'My Post', content: 'body', tags: 'webdev' }, ctx);
      expect(result.success).toBe(true);
      expect(result.data.title).toBe('My Post');
      expect(result.data.tags).toBe('webdev');
      expect(result.data.url).toBeDefined();
    }, 15000);

    it('should include publish tip on success', async () => {
      const handler = getHandler('publish');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      const result = await handler({ title: 'Test', content: 'body' }, ctx);
      if (result.success) {
        expect(tipsMessages(result.tips).some((t: string) => t.includes('Test') && t.includes('掘金'))).toBe(true);
      }
    }, 15000);

    it('should close page by default on success', async () => {
      const handler = getHandler('publish');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      const result = await handler({ title: 'T', content: 'C' }, ctx);
      if (result.success) {
        expect(page.close).toHaveBeenCalled();
      }
    }, 15000);

    it('should keep page alive when keepAlive is true', async () => {
      const handler = getHandler('publish');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      const result = await handler({ title: 'T', content: 'C', keepAlive: true }, ctx);
      if (result.success) {
        expect(page.close).not.toHaveBeenCalled();
      }
    }, 15000);
  });

  describe('draft command', () => {
    it('should throw when no page in context', async () => {
      const handler = getHandler('draft');
      await expect(handler({ title: 'T', content: 'C' }, { storage: { set: vi.fn() } })).rejects.toThrow('需要浏览器页面');
    });

    it('should navigate to editor page', async () => {
      const handler = getHandler('draft');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      await handler({ title: 'Draft', content: 'Content' }, ctx);
      expect(page.goto).toHaveBeenCalledWith(
        'https://juejin.cn/editor/drafts/new',
        expect.objectContaining({ waitUntil: 'domcontentloaded' })
      );
    }, 15000);

    it('should return saved as true on success', async () => {
      const handler = getHandler('draft');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      const result = await handler({ title: 'My Draft', content: 'content' }, ctx);
      if (result.success) {
        expect(result.data.saved).toBe(true);
        expect(result.data.title).toBe('My Draft');
      }
    }, 15000);

    it('should include draft saved tip on success', async () => {
      const handler = getHandler('draft');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      const result = await handler({ title: 'Draft Title', content: 'c' }, ctx);
      if (result.success) {
        expect(tipsMessages(result.tips).some((t: string) => t.includes('Draft Title') && t.includes('草稿'))).toBe(true);
      }
    }, 15000);
  });

  // ── ERR-20261022-002：draft/publish 重试不幂等（标题两股流叠加、正文 0 字、
  //    超时不上报已建草稿）──
  describe('draft/publish retry idempotency (ERR-20261022-002)', () => {
    it('draft: title typed at most once across retries and never appended', async () => {
      const handler = getHandler('draft');
      const page = createMockPage({ titleVisible: true });
      const ctx = createMockCtx(page);
      const params = { title: '跨域穿透验证', content: '# 正文' };
      await handler(params, ctx);   // 第一次尝试
      await handler(params, ctx);   // 盲目重跑（超时后的典型动作）
      expect(page.state.titleValue).toBe('跨域穿透验证');          // 没有叠成两份
      expect(page.titlePresses.length).toBe('跨域穿透验证'.length); // 只输入过一次
    }, 15000);

    it('draft: residual differing title is cleared and typed once (never appended)', async () => {
      const handler = getHandler('draft');
      const page = createMockPage({ titleVisible: true, titleValue: '旧的残留标题' });
      const result = await handler({ title: '新标题', content: '# 内容' }, createMockCtx(page));
      expect(result.success).toBe(true);
      expect(page.state.titleValue).toBe('新标题');
      expect(page.state.titleValue).not.toBe('旧的残留标题新标题');
    }, 15000);

    it('draft: body never doubles on retry (CodeMirror setValue replaces, second run skips)', async () => {
      const handler = getHandler('draft');
      const page = createMockPage({ titleVisible: true });
      const ctx = createMockCtx(page);
      const params = { title: 'T', content: '# 只写一次' };
      await handler(params, ctx);
      await handler(params, ctx);
      expect(page.state.bodyValue).toBe('# 只写一次');
      const setValueCalls = page.evaluate.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .filter((e: string) => e.includes('CodeMirror.setValue'));
      expect(setValueCalls.length).toBe(1); // 第二次读到内容已就位 → 跳过
    }, 15000);

    it('draft: 0-char body write is a hard failure, not a silent success', async () => {
      const handler = getHandler('draft');
      const page = createMockPage({ editorMode: 'none' });
      const result = await handler({ title: 'T', content: '# 内容' }, createMockCtx(page));
      expect(result.success).toBe(false);
      expect(result.message).toContain('正文编辑器未找到');
    }, 15000);

    it('draft: body read-back beyond 1.5x expected is rejected as duplicate write', async () => {
      const handler = getHandler('draft');
      const page = createMockPage({ writeResultLen: 999 });
      const result = await handler({ title: 'T', content: '# 内容' }, createMockCtx(page));
      expect(result.success).toBe(false);
      expect(result.message).toContain('重复写入');
    }, 15000);

    it('draft: contradictory title read-back (interleaved streams) is detected', async () => {
      const handler = getHandler('draft');
      const page = createMockPage({ titleVisible: true, titleReadOverride: '另一股流写入的值' });
      const result = await handler({ title: '正确标题', content: '# 内容' }, createMockCtx(page));
      expect(result.success).toBe(false);
      expect(result.message).toContain('输入校验失败');
    }, 15000);

    it('draft: when keystrokes cannot reach the page, the title is written through fill instead', async () => {
      const handler = getHandler('draft');
      const page = createMockPage({ titleVisible: true, keystrokesDropped: true });
      const result = await handler({ title: '后台草稿', content: '# 内容' }, createMockCtx(page));
      expect(result.success).toBe(true);
      expect(page.state.titleValue).toBe('后台草稿');
      expect(page.titlePresses).toEqual([]); // 没有一个按键被当作已送达
    }, 15000);

    it('draft: another typing error is not masked by the fill fallback', async () => {
      const handler = getHandler('draft');
      const page = createMockPage({ titleVisible: true, pressError: 'element is not visible' });
      const result = await handler({ title: 'T', content: '# 内容' }, createMockCtx(page));
      expect(result.success).toBe(false);
      expect(result.message).toContain('element is not visible');
    }, 15000);

    it('draft: reports the observed draft (URL/ID) when a later step fails', async () => {
      const handler = getHandler('draft');
      const page = createMockPage({
        titleVisible: true,
        url: 'https://juejin.cn/editor/drafts/7699014849130004531',
        failBodyWrite: true,
      });
      const result = await handler({ title: 'T', content: '# 内容' }, createMockCtx(page));
      expect(result.success).toBe(false);
      const tips = tipsMessages(result.tips).join('\n');
      expect(tips).toContain('7699014849130004531');
      expect(tips).toContain('https://juejin.cn/editor/drafts/7699014849130004531');
      expect(tips).toContain('勿盲目重跑');
    }, 15000);

    it('draft: success returns observed draftId/draftUrl when the URL lands on the draft', async () => {
      const handler = getHandler('draft');
      const page = createMockPage({
        titleVisible: true,
        url: 'https://juejin.cn/editor/drafts/7699014849130004531',
      });
      const result = await handler({ title: 'T', content: '# 内容' }, createMockCtx(page));
      expect(result.success).toBe(true);
      expect(result.data.draftId).toBe('7699014849130004531');
      expect(result.data.draftUrl).toBe('https://juejin.cn/editor/drafts/7699014849130004531');
    }, 15000);

    it('draft: when the save confirmation never arrives, saved stays true and no draftId is claimed', async () => {
      const handler = getHandler('draft');
      const page = createMockPage({ titleVisible: true });
      const result = await handler({ title: 'T', content: '# 内容' }, createMockCtx(page));
      expect(result.success).toBe(true);
      expect(result.data.saved).toBe(true);
      expect(result.data.draftId).toBeUndefined();
      expect(tipsMessages(result.tips).some((t: string) => t.includes('未观测到草稿 URL'))).toBe(true);
    }, 15000);

    it('publish: later-step failure reports the observed draft instead of a bare error', async () => {
      const handler = getHandler('publish');
      const page = createMockPage({
        titleVisible: true,
        url: 'https://juejin.cn/editor/drafts/7699014849130004531',
        publishVisible: true,
      });
      const ctx = createMockCtx(page);
      const result = await handler({ title: 'T', content: 'C' }, ctx);
      expect(result.success).toBe(false);
      expect(tipsMessages(result.tips).join('\n')).toContain('7699014849130004531');
    }, 15000);

    it('publish: field editor body is inserted once across retries (insertText never appends)', async () => {
      const handler = getHandler('publish');
      const page = createMockPage({ titleVisible: true, editorMode: 'field' });
      const ctx = createMockCtx(page);
      const params = { title: 'T', content: 'C'.repeat(120) };
      await handler(params, ctx);
      await handler(params, ctx);
      expect(page.state.bodyValue).toBe('C'.repeat(120));
      expect(page.keyboard.insertText).toHaveBeenCalledTimes(1);
    }, 15000);

    it('publish: residual field body is select-all replaced, not appended', async () => {
      const handler = getHandler('publish');
      const page = createMockPage({ titleVisible: true, editorMode: 'field', bodyValue: '旧的正文' });
      const result = await handler({ title: 'T', content: '# 新内容' }, createMockCtx(page));
      expect(result.success).toBe(true);
      expect(page.state.bodyValue).toBe('# 新内容');
      expect(page.state.bodyValue).not.toBe('旧的正文# 新内容');
    }, 15000);
  });

  describe('update-profile command', () => {
    it('should throw when no page in context', async () => {
      const handler = getHandler('update-profile');
      await expect(handler({ url: 'https://example.com' }, { storage: { set: vi.fn() } })).rejects.toThrow('需要浏览器页面');
    });

    it('should navigate to settings page', async () => {
      const handler = getHandler('update-profile');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      await handler({ url: 'https://example.com' }, ctx);
      expect(page.goto).toHaveBeenCalledWith(
        'https://juejin.cn/user/settings/profile',
        expect.objectContaining({ waitUntil: 'domcontentloaded' })
      );
    }, 15000);

    it('should return url and updated in data', async () => {
      const handler = getHandler('update-profile');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      const result = await handler({ url: 'https://example.com' }, ctx);
      expect(result.data.url).toBe('https://example.com');
      expect(result.data.updated).toBe(true);
    }, 15000);

    it('should include profile update tip', async () => {
      const handler = getHandler('update-profile');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      const result = await handler({ url: 'https://example.com' }, ctx);
      expect(tipsMessages(result.tips).some((t: string) => t.includes('Profile'))).toBe(true);
    }, 15000);

    it('should handle bio parameter', async () => {
      const handler = getHandler('update-profile');
      const page = createMockPage();
      const ctx = createMockCtx(page);
      const result = await handler({ url: 'https://example.com', bio: 'Developer' }, ctx);
      expect(result.data.updated).toBe(true);
    }, 15000);
  });

  describe('fetch-articles command (issue #532: content API, no DOM scrape)', () => {
    const FIRST = {
      article_id: '7412345678901234567',
      article_info: { title: 'Post 1', view_count: 100, like_count: 5, comment_count: 2, ctime: 1767225600 },
    };
    const SECOND = {
      article_id: '7300000000000000001',
      article_info: { title: 'Post 2', view_count: 20, like_count: 1, comment_count: 0, ctime: 1706745600 },
    };
    const API = 'https://content_api.juejin.cn/content_api/v1/article/query_list';

    /** page.evaluate as the plugin uses it: one fetch from the page, answered with an API-shaped payload */
    function apiPage(reply: { status?: number; payload?: unknown; text?: string; error?: string } = {}) {
      const page = createMockPage();
      const calls: Array<{ fn: unknown; arg: unknown }> = [];
      const text = reply.text ?? JSON.stringify(reply.payload ?? { err_code: 0, err_msg: 'success', data: [FIRST, SECOND], cursor: '2' });
      page.evaluate = vi.fn((fn: unknown, arg?: unknown): Promise<unknown> => {
        calls.push({ fn, arg });
        const { cursor, limit } = arg as { cursor: string; limit: number };
        return Promise.resolve({ status: reply.status ?? 200, text, body: { cursor, limit, sort_type: 2 }, error: reply.error });
      });
      return { page, calls };
    }

    it('should throw when no page in context', async () => {
      const handler = getHandler('fetch-articles');
      await expect(handler({}, { storage: { set: vi.fn() } })).rejects.toThrow('需要浏览器页面');
    });

    it('navigates to juejin.cn (the cookie domain) before calling the API from the page', async () => {
      const handler = getHandler('fetch-articles');
      const page = createMockPage();
      page.evaluate = vi.fn((): Promise<unknown> => Promise.resolve({ status: 200, text: '{"err_code":0,"data":[],"cursor":"0"}', body: {} }));
      const order: string[] = [];
      page.goto.mockImplementation(async () => { order.push('goto'); });
      page.evaluate.mockImplementation((): Promise<unknown> => { order.push('evaluate'); return Promise.resolve({ status: 200, text: '{"err_code":0,"data":[]}', body: {} }); });
      const result = await handler({}, createMockCtx(page));
      expect(page.goto).toHaveBeenCalledTimes(1);
      expect(page.goto).toHaveBeenCalledWith('https://juejin.cn/', expect.objectContaining({ waitUntil: 'domcontentloaded' }));
      expect(order).toEqual(['goto', 'evaluate']);
      expect(result.success).toBe(true);
    }, 15000);

    it('the request goes to content_api query_list with cursor, limit and sort_type in the JSON body, cookies included', async () => {
      const handler = getHandler('fetch-articles');
      const { page, calls } = apiPage();
      await handler({ cursor: '40' }, createMockCtx(page));
      expect(calls).toHaveLength(1);
      expect(calls[0].arg).toEqual({ url: API, cursor: '40', limit: 20 });
      const source = String(calls[0].fn);
      expect(source).toMatch(/credentials: ['"]include['"]/);
      expect(source).toMatch(/method: ['"]POST['"]/);
      expect(source).toContain('JSON.stringify(body)');
      expect(source).toMatch(/sort_type: 2/);
      expect(page.click).not.toHaveBeenCalled();
    }, 15000);

    it('maps every article to the exact row shape', async () => {
      const handler = getHandler('fetch-articles');
      const { page } = apiPage();
      const result = await handler({}, createMockCtx(page));
      expect(result.success).toBe(true);
      expect(result.data).toEqual([
        { title: 'Post 1', url: 'https://juejin.cn/post/7412345678901234567', views: '100', likes: '5', comments: '2', date: '2026-01-01' },
        { title: 'Post 2', url: 'https://juejin.cn/post/7300000000000000001', views: '20', likes: '1', comments: '0', date: '2024-02-01' },
      ]);
      const tips = tipsMessages(result.tips);
      expect(tips.some((m: string) => m.includes('2 篇'))).toBe(true);
      expect(tips.join('\n')).toContain('下一页游标：2');
    }, 15000);

    it('honours --limit: sent to the API and applied to the rows', async () => {
      const handler = getHandler('fetch-articles');
      const { page, calls } = apiPage();
      const result = await handler({ limit: 1 }, createMockCtx(page));
      expect(calls[0].arg).toEqual(expect.objectContaining({ limit: 1 }));
      expect(result.data).toHaveLength(1);
      expect(result.data[0].title).toBe('Post 1');
    }, 15000);

    it('limit is clamped to 1..100 and a missing cursor is sent as "0"', async () => {
      const handler = getHandler('fetch-articles');
      const { page, calls } = apiPage();
      await handler({ limit: 5000 }, createMockCtx(page));
      expect(calls[0].arg).toEqual(expect.objectContaining({ limit: 100, cursor: '0' }));
    }, 15000);

    it('rows without a usable article_info are dropped, not returned as junk', async () => {
      const handler = getHandler('fetch-articles');
      const { page } = apiPage({ payload: { err_code: 0, data: [null, { article_id: '9' }, { article_id: '8', article_info: { title: 'Only title' } }], cursor: '' } });
      const result = await handler({}, createMockCtx(page));
      expect(result.data).toEqual([
        { title: 'Only title', url: 'https://juejin.cn/post/8', views: '0', likes: '0', comments: '0', date: '' },
      ]);
      expect(tipsMessages(result.tips).join('\n')).not.toContain('下一页游标');
    }, 15000);

    it('err_code !== 0: fail with the API code and message, plus what was requested', async () => {
      const handler = getHandler('fetch-articles');
      const { page } = apiPage({ payload: { err_code: 4001, err_msg: 'error params' } });
      const result = await handler({}, createMockCtx(page));
      expect(result.success).toBe(false);
      expect(result.message).toContain('err_code 4001');
      expect(result.message).toContain('error params');
      const tips = tipsMessages(result.tips).join('\n');
      expect(tips).toContain(`POST ${API}`);
      expect(tips).toContain('sort_type');
    }, 15000);

    it('HTTP 403 with a verification message is reported as is, with the re-login hint', async () => {
      const handler = getHandler('fetch-articles');
      const { page } = apiPage({ status: 403, payload: { err_code: -1, err_msg: '验证失败' } });
      const result = await handler({}, createMockCtx(page));
      expect(result.success).toBe(false);
      expect(result.message).toContain('HTTP 403');
      expect(result.message).toContain('验证失败');
      expect(tipsMessages(result.tips).join('\n')).toContain('juejin login');
    }, 15000);

    it('a non-JSON reply (risk page, gateway error) fails with the reply snippet', async () => {
      const handler = getHandler('fetch-articles');
      const { page } = apiPage({ status: 502, text: '<html>bad gateway</html>' });
      const result = await handler({}, createMockCtx(page));
      expect(result.success).toBe(false);
      expect(result.message).toContain('HTTP 502');
      expect(tipsMessages(result.tips).join('\n')).toContain('bad gateway');
    }, 15000);

    it('a network error inside the page fails with tips', async () => {
      const handler = getHandler('fetch-articles');
      const { page } = apiPage({ error: 'Failed to fetch' });
      const result = await handler({}, createMockCtx(page));
      expect(result.success).toBe(false);
      expect(result.message).toContain('Failed to fetch');
      expect(tipsMessages(result.tips).join('\n')).toContain(API);
    }, 15000);

    it('still fails (not ok) when navigation throws', async () => {
      const handler = getHandler('fetch-articles');
      const page = createMockPage();
      page.goto = vi.fn(async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); });
      const result = await handler({}, createMockCtx(page));
      expect(result.success).toBe(false);
      expect(page.goto).toHaveBeenCalledTimes(2); // one retry for a transient failure
      expect(page.evaluate).not.toHaveBeenCalled();
    }, 15000);

    it('a non-transient navigation error is not retried', async () => {
      const handler = getHandler('fetch-articles');
      const page = createMockPage();
      page.goto = vi.fn(async () => { throw new Error('Session closed'); });
      const result = await handler({}, createMockCtx(page));
      expect(result.success).toBe(false);
      expect(page.goto).toHaveBeenCalledTimes(1);
    }, 15000);

    it('a transient navigation failure is retried once and then succeeds', async () => {
      const handler = getHandler('fetch-articles');
      const page = createMockPage();
      page.goto = vi.fn()
        .mockRejectedValueOnce(new Error('net::ERR_TIMED_OUT'))
        .mockResolvedValueOnce(undefined);
      page.evaluate = vi.fn((): Promise<unknown> => Promise.resolve({ status: 200, text: '{"err_code":0,"data":[]}', body: {} }));
      const result = await handler({}, createMockCtx(page));
      expect(result.success).toBe(true);
      expect(page.goto).toHaveBeenCalledTimes(2);
    }, 15000);
  });

  it('upload-image takes --path as the canonical argument and keeps --image as a deprecated alias', () => {
    const cfg = mockSite.command.mock.calls.find((c: unknown[]) => c[0] === 'upload-image')![1] as {
      parameters: { safeParse: (v: unknown) => { success: boolean } };
    };
    expect(cfg.parameters.safeParse({ path: '/abs/cover.png' }).success).toBe(true);
    expect(cfg.parameters.safeParse({ image: '/abs/cover.png' }).success).toBe(true);
    expect(cfg.parameters.safeParse({}).success).toBe(false);
  });

  it('login hook should set storage', async () => {
    const loginFn = mockSite.login.mock.calls[0][0] as Function;
    const storage = { set: vi.fn(), get: vi.fn(), delete: vi.fn(), keys: vi.fn(() => []), clear: vi.fn() };
    const page = createMockPage();
    await loginFn({ page, storage });
    expect(storage.set).toHaveBeenCalledWith('juejin_login', expect.objectContaining({ at: expect.any(Number) }));
  });

  it('logout hook should delete login storage', async () => {
    const logoutFn = mockSite.logout.mock.calls[0][0] as Function;
    const storage = { set: vi.fn(), get: vi.fn(), delete: vi.fn(), keys: vi.fn(() => []), clear: vi.fn() };
    await logoutFn({ storage });
    expect(storage.delete).toHaveBeenCalledWith('juejin_login');
  });
});

// ── isLogin：登录守卫读的是渲染出来的东西，不是 HTML 源码 ──────────────────
//
// 2026-12-04/05 在极云浏览器里的掘金页面上实测：goto 返回后 document.body.textContent
// 以一段内联 SPA 路由脚本开头，前 200 个字符全是脚本源码。旧判定（「前 200 字符含
// 登录 / 注册」）读的正是这段代码：未登录首页上「登录」按钮排在脚本之后、落在窗口外，
// 它答的是「已登录」。现在页面侧只看三样东西：登录页路径、渲染出来的登录入口、
// 渲染出来的头像。

/** 实测的 body 开头：内联路由脚本的前 200 个字符（原样） */
const INLINE_ROUTER_SCRIPT = `(function () {
    const pages = [
        /^\\/$/,
        /^\\/following$/,
        /^\\/recommended$/,
        '^/pins.*',
        '^/pin.*',
        /^\\/course(?!\\/payment\\/)/,
        /^\\/post\\/.*/,
        '^/pins.*',
        '^/post.*',
        /^\\/course(?!\\/payment\\/)/,
`;

/** cheerio's node type (its own `AnyNode` is not exported from the package root) */
type CheerioNode = ReturnType<cheerio.CheerioAPI> extends cheerio.Cheerio<infer N> ? N : never;
type AnyCheerio = cheerio.Cheerio<CheerioNode>;

const SIGNED_IN_HEADER = '<header><div class="avatar-wrap"><img class="avatar" src="https://cdn.example/u.png"></div></header>';
const ANONYMOUS_HEADER = '<header><nav><a href="/pins">沸点</a></nav><button class="login-button">登录</button><button class="register-button">注册</button></header>';
const FEED = '<main><div class="entry"><a href="/post/1">前端转行干能干什么？</a></div></main>';

/** A juejin page the way it was measured: the router script first, then the app. */
function juejinPage(header: string, extra = ''): string {
  return `<!doctype html><html><body><script>${INLINE_ROUTER_SCRIPT}</script><div id="__nuxt">${header}${FEED}</div>${extra}</body></html>`;
}

/**
 * Puts a page in front of the probe: what `page.evaluate` serialises runs here against
 * `document` / `window` / `location` built from the HTML with cheerio.
 *   data-hidden      display: none (and so are its descendants)
 *   data-invisible   visibility: hidden
 *   data-zero-size   laid out, but with no size
 */
function renderPage(html: string, pathname = '/'): { textContentReads: () => number } {
  const $ = cheerio.load(html);
  let textContentReads = 0;
  const styles = new Map<object, { display: string; visibility: string }>();
  const wrappers = new Map<CheerioNode, object>();

  const within = (el: AnyCheerio, selector: string): boolean =>
    el.is(selector) || el.closest(selector).length > 0;
  const wrap = (node: CheerioNode): object => {
    const existing = wrappers.get(node);
    if (existing) return existing;
    const el = $(node);
    const displayNone = within(el, '[data-hidden]');
    const visibilityHidden = within(el, '[data-invisible]');
    const zeroSize = el.is('[data-zero-size]');
    const element = {
      get textContent(): string { return el.text(); },
      classList: { contains: (name: string): boolean => el.hasClass(name) },
      getBoundingClientRect: (): { width: number; height: number } =>
        displayNone || visibilityHidden || zeroSize ? { width: 0, height: 0 } : { width: 24, height: 24 },
    };
    styles.set(element, { display: displayNone ? 'none' : '', visibility: visibilityHidden ? 'hidden' : '' });
    wrappers.set(node, element);
    return element;
  };

  vi.stubGlobal('document', {
    querySelectorAll: (selector: string): object[] => $(selector).toArray().map(wrap),
    get body(): { innerText: string; textContent: string } | null {
      if ($('body').length === 0) return null;
      return {
        // rendered text: no script, no style, nothing hidden
        get innerText(): string {
          const visible = $('body').clone();
          visible.find('script, style, [data-hidden], [data-invisible]').remove();
          return visible.text();
        },
        get textContent(): string {
          textContentReads += 1;
          return $('body').text();
        },
      };
    },
  });
  vi.stubGlobal('window', {
    getComputedStyle: (el: object): { display: string; visibility: string } =>
      styles.get(el) ?? { display: '', visibility: '' },
  });
  vi.stubGlobal('location', { pathname });
  return { textContentReads: () => textContentReads };
}

/** The page the plugin's probe sees: `evaluate` runs the function it is given, right here. */
function probePage(): { page: Record<string, unknown>; evaluate: ReturnType<typeof vi.fn> } {
  const evaluate = vi.fn(async (fn: unknown): Promise<unknown> => {
    if (typeof fn !== 'function') throw new Error('the probe is expected to be passed as a function');
    return (fn as () => unknown)();
  });
  return { page: { evaluate }, evaluate };
}

/** What the plugin handed to createSite — the login guard reads `isLogin` off it. */
function siteConfig(): { name: string; isLogin: (ctx: unknown) => Promise<boolean> } {
  const calls = mockXCLI.createSite.mock.calls as unknown as Array<[unknown]>;
  return calls[0][0] as { name: string; isLogin: (ctx: unknown) => Promise<boolean> };
}

function isLogin(): (ctx: unknown) => Promise<boolean> {
  return siteConfig().isLogin;
}

async function guardVerdict(page: Record<string, unknown>): Promise<{ ok: boolean; code?: string }> {
  const config = siteConfig();
  const verdict = await checkPluginLoginRequired({
    site: { name: config.name, config: { ...config, requiresLogin: true } } as unknown as Parameters<typeof checkPluginLoginRequired>[0]['site'],
    command: { loginRequired: 'required' },
    commandName: 'fetch-articles',
    ctx: { page },
    sessionName: 'jj',
  });
  return { ok: verdict.ok, code: verdict.data?.code };
}

describe('juejin isLogin (the login guard reads what the page renders)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    plugin(mockXCLI as unknown as Parameters<typeof plugin>[0]);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('the fixture is the measured shape: the router script fills the first 200 characters', () => {
    expect(INLINE_ROUTER_SCRIPT.trim()).toMatch(/^\(function \(\) \{\s+const pages = \[/);
    expect(INLINE_ROUTER_SCRIPT.trim().slice(0, 200)).not.toMatch(/登录|注册/);
    // …so the old test ("the first 200 characters of textContent contain 登录 / 注册") answered
    // "logged in" for a page whose 登录 button is on screen
    const body = cheerio.load(juejinPage(ANONYMOUS_HEADER))('body').text().trim();
    expect(body.slice(0, 200)).not.toMatch(/登录|注册/);
    expect(body.slice(200)).toContain('登录');
  });

  it('(a) a rendered avatar and no 登录 entry: signed in — one round trip, body.textContent never read', async () => {
    const rendered = renderPage(juejinPage(SIGNED_IN_HEADER));
    const { page, evaluate } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(true);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(rendered.textContentReads()).toBe(0);
  });

  it('(a) passes the login guard, so fetch-articles runs', async () => {
    renderPage(juejinPage(SIGNED_IN_HEADER));
    const { page } = probePage();
    expect(await guardVerdict(page)).toEqual({ ok: true });
  });

  it('(b) no avatar and a rendered 登录 button: blocked', async () => {
    const rendered = renderPage(juejinPage(ANONYMOUS_HEADER));
    const { page, evaluate } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(false);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(rendered.textContentReads()).toBe(0);
  });

  it('(b) stops fetch-articles with LOGIN_REQUIRED', async () => {
    renderPage(juejinPage(ANONYMOUS_HEADER));
    const { page } = probePage();
    expect(await guardVerdict(page)).toEqual({ ok: false, code: 'LOGIN_REQUIRED' });
  });

  it('(c) body text that is script source with 登录 in it, but an avatar and no entry: passes', async () => {
    // the same page, with a router script that happens to name its login routes in Chinese
    const page_html = juejinPage(SIGNED_IN_HEADER).replace(
      INLINE_ROUTER_SCRIPT,
      `(function () { const pages = [ { path: '/login', name: '登录' }, { path: '/register', name: '注册' } ];`,
    );
    const $ = cheerio.load(page_html);
    expect($('body').text().trim().slice(0, 200)).toMatch(/登录/); // the old test would have said "logged out"
    renderPage(page_html);
    const { page, evaluate } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(true);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it('a 登录 entry that is only written in prose, a link labelled 立即登录, a button saying 登 录: none is an entry', async () => {
    renderPage(juejinPage(SIGNED_IN_HEADER, `
      <article>请先登录再收藏这篇文章，登录后可查看历史记录。</article>
      <a class="promo" href="/login?source=promo">立即登录</a>
      <button class="split">登 录</button>
    `));
    const { page } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(true);
  });

  it('a `.login-button` is an entry whatever its text', async () => {
    renderPage(juejinPage('<header><a class="login-button" href="/login"><img class="avatar-guest" src="x.png">登 录</a></header>'));
    const { page } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(false);
  });

  it('a 登录 entry outranks an avatar: the signed-out feed shows authors too', async () => {
    renderPage(juejinPage(ANONYMOUS_HEADER, '<div class="entry"><img class="avatar" src="https://cdn.example/a.png"></div>'));
    const { page } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(false);
  });

  it('a 登录 button that is display: none (a collapsed menu) is not rendered: no evidence', async () => {
    renderPage(juejinPage('<header><div data-hidden><button class="login-button">登录</button></div></header>'));
    const { page } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(true);
  });

  it('a 登录 entry with no size (a collapsed bar) is not rendered: no evidence', async () => {
    renderPage(juejinPage('<header><button class="login-button" data-zero-size>登录</button></header>'));
    const { page } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(true);
  });

  it('an avatar that is display: none is not the positive signal; the entry beside it decides', async () => {
    renderPage(juejinPage('<header><span data-hidden><img class="avatar" src="x.png"></span><button class="login-button">登录</button></header>'));
    const { page } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(false);
  });

  it('the login page is never a signed-in page, avatar or not', async () => {
    renderPage(juejinPage(SIGNED_IN_HEADER), '/login?url=https%3A%2F%2Fjuejin.cn%2F');
    const { page } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(false);
  });

  it('a path that merely contains /login later on is not the login page', async () => {
    renderPage(juejinPage(SIGNED_IN_HEADER), '/post/7241553642408298557/login-guide');
    const { page } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(true);
  });

  it('(d) a blank page (about:blank, nothing mounted yet) is no evidence: not blocked', async () => {
    renderPage('<!doctype html><html><head></head><body></body></html>');
    const { page, evaluate } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(true);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it('(d) …and so is a page with content but neither an avatar nor an entry', async () => {
    renderPage(juejinPage('<header><nav><a href="/pins">沸点</a></nav></header>'));
    const { page } = probePage();
    await expect(isLogin()({ page })).resolves.toBe(true);
    expect(await guardVerdict(page)).toEqual({ ok: true });
  });

  it('a probe that cannot run (the page is mid-navigation) does not block: true, as before', async () => {
    const evaluate = vi.fn(async (): Promise<unknown> => { throw new Error('Execution context was destroyed'); });
    await expect(isLogin()({ page: { evaluate } })).resolves.toBe(true);
  });

  it('no page at all: true, as before', async () => {
    await expect(isLogin()({})).resolves.toBe(true);
    await expect(isLogin()({ page: null })).resolves.toBe(true);
  });
});

import { randomPause } from '../../.xcli/plugins/shared/humanize.js';

describe('humanize production default (P1-4 guard)', () => {
  it('default sleeper performs a real timed delay', async () => {
    __setHumanizeSleeperForTests(); // restore production default
    const start = Date.now();
    await randomPause(30, 30);
    expect(Date.now() - start).toBeGreaterThanOrEqual(25);
  });
});
