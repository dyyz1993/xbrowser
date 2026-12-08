/**
 * #565 —— 桥的任务组归属与收尾范围（CLI 插件层）。
 *
 * - `chrome-bridge tabs` 与 `exec --cmd tabs` 透传扩展返回的 `groupId` / `task`，
 *   用户自己的 tab 不带这两个字段；支持 `--task` / `--group` / `--session` 过滤
 * - `finish` 默认不再关任何组：只列出现有活跃任务组并提示用 `--task <名>` 或 `--all`；
 *   `finish --task/--name/--session <名>` 只关指定组；未知组名拒绝且不发 `task-close`；
 *   `finish --all` 显式保留旧的全关语义
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import chromeBridge from '../../.xcli/plugins/chrome-bridge/index.js';

type Site = { command: ReturnType<typeof vi.fn>; login: ReturnType<typeof vi.fn>; logout: ReturnType<typeof vi.fn> };
type Xcli = { createSite: ReturnType<typeof vi.fn> };
type Handler = (params: unknown, ctx?: unknown) => Promise<unknown>;
interface Sent { cmd: string; args: Record<string, unknown> }

function makeMock(): { site: Site; xcli: Xcli } {
  const site: Site = { command: vi.fn(), login: vi.fn(), logout: vi.fn() };
  const xcli: Xcli = { createSite: vi.fn(() => site) };
  return { site, xcli };
}

function getCmd(site: Site, name: string): Handler {
  const call = site.command.mock.calls.find((c: unknown[]) => c[0] === name);
  if (!call) throw new Error(`${name} not registered`);
  return (call[1] as { handler: Handler }).handler;
}

/** 让每次 POST /exec 由 `reply(cmd, args)` 应答，并记下发出的命令。 */
function mockBridge(reply: (sent: Sent) => unknown): { sent: () => Sent[] } {
  const sentList: Sent[] = [];
  global.fetch = vi.fn((_url: unknown, init?: unknown): Promise<{ json(): Promise<unknown> }> => {
    const sent = JSON.parse((init as { body: string }).body) as Sent;
    sentList.push(sent);
    return Promise.resolve({ json: () => Promise.resolve(reply(sent)) });
  }) as unknown as typeof fetch;
  return { sent: () => sentList };
}

const TASK_LIST = [
  { name: 'scrape-docs', kind: 'explicit', title: 'xb-task-scrape-docs', groupId: 11, tabs: [{ id: 501 }, { id: 502 }] },
  { name: 'write-post', kind: 'explicit', title: 'xb-task-write-post', groupId: 12, tabs: [{ id: 503 }] },
];

const MIXED_TABS = [
  { id: 501, title: 'Docs', url: 'https://docs.example', active: false, groupId: 11, task: 'scrape-docs' },
  { id: 503, title: 'Post', url: 'https://post.example', active: false, groupId: 12, task: 'write-post' },
  { id: 900, title: 'Mail', url: 'https://mail.example', active: true },
];

describe('chrome-bridge tabs & exec --cmd tabs mark task-group ownership (#565)', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it('exec --cmd tabs preserves groupId and task; user tabs have neither', async () => {
    mockBridge(() => ({ ok: true, data: MIXED_TABS }));
    const { site, xcli } = makeMock();
    chromeBridge(xcli as never);

    const r = JSON.stringify(await getCmd(site, 'exec')({ cmd: 'tabs' }, {}));
    const parsed = JSON.parse(r) as { data: { result: Array<Record<string, unknown>> } };
    expect(parsed.data.result[0]).toMatchObject({ id: 501, groupId: 11, task: 'scrape-docs' });
    // 用户自己的 tab：不是任务组，两个字段都没有（不是 null / -1 这种假值）
    expect('groupId' in parsed.data.result[2]).toBe(false);
    expect('task' in parsed.data.result[2]).toBe(false);
  });

  it('exec --cmd tabs --task <名> sends task filter and keeps only that group\'s tabs', async () => {
    const { sent } = mockBridge(() => ({ ok: true, data: MIXED_TABS }));
    const { site, xcli } = makeMock();
    chromeBridge(xcli as never);

    const r = JSON.stringify(await getCmd(site, 'exec')({ cmd: 'tabs', task: 'write-post' }, {}));
    expect(sent()[0]).toEqual({ cmd: 'tabs', args: { task: 'write-post' } });
    const parsed = JSON.parse(r) as { data: { result: Array<{ id: number }> } };
    expect(parsed.data.result.map((t) => t.id)).toEqual([503]);
  });

  it('exec --cmd tabs --task says so when no tabs match', async () => {
    mockBridge(() => ({ ok: true, data: [] }));
    const { site, xcli } = makeMock();
    chromeBridge(xcli as never);

    const r = JSON.stringify(await getCmd(site, 'exec')({ cmd: 'tabs', task: 'no-such-task' }, {}));
    expect(r).toContain('no-such-task');
    expect(r).toContain('xbrowser chrome-bridge task --action list');
  });

  it('chrome-bridge tabs command supports --group / --task / --session filtering', async () => {
    const { sent } = mockBridge(() => ({ ok: true, data: MIXED_TABS }));
    const { site, xcli } = makeMock();
    chromeBridge(xcli as never);

    const r = JSON.stringify(await getCmd(site, 'tabs')({ group: 'scrape-docs' }, {}));
    expect(sent()[0]).toEqual({ cmd: 'tabs', args: { task: 'scrape-docs' } });
    const parsed = JSON.parse(r) as { data: { tabs: Array<{ id: number; groupId?: number; task?: string }>; total: number } };
    expect(parsed.data.total).toBe(1);
    expect(parsed.data.tabs).toEqual([
      expect.objectContaining({ id: 501, groupId: 11, task: 'scrape-docs' }),
    ]);
  });
});

describe('chrome-bridge finish only closes what it is told to (#565)', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it('without arguments it closes nothing and lists the groups instead', async () => {
    const { sent } = mockBridge((s) => (s.cmd === 'task-list' ? { ok: true, data: TASK_LIST } : { ok: true, data: {} }));
    const { site, xcli } = makeMock();
    chromeBridge(xcli as never);

    const r = JSON.stringify(await getCmd(site, 'finish')({}, {}));

    // 修复前：这里发的是 task-close（不带名字 = 关掉所有会话的任务组）
    expect(sent().map((s) => s.cmd)).toEqual(['task-list']);
    const parsed = JSON.parse(r) as { data: { closed: number; dryRun: boolean; groups: Array<{ name: string; tabs: number }> } };
    expect(parsed.data.closed).toBe(0);
    expect(parsed.data.dryRun).toBe(true);
    expect(parsed.data.groups.map((g) => g.name).sort()).toEqual(['scrape-docs', 'write-post']);
    expect(r).toContain('finish --task <名>');
    expect(r).toContain('finish --all');
  });

  it('--task <名> (and --name / --session aliases) closes exactly that group', async () => {
    const { sent } = mockBridge((s) => (s.cmd === 'task-close' ? { ok: true, data: { closed: 1, ungrouped: 0 } } : { ok: true, data: TASK_LIST }));
    const { site, xcli } = makeMock();
    chromeBridge(xcli as never);

    const r1 = JSON.stringify(await getCmd(site, 'finish')({ task: 'write-post' }, {}));
    const r2 = JSON.stringify(await getCmd(site, 'finish')({ name: 'scrape-docs' }, {}));
    const r3 = JSON.stringify(await getCmd(site, 'finish')({ session: 'write-post' }, {}));

    const closes = sent().filter((s) => s.cmd === 'task-close');
    expect(closes.map((c) => c.args)).toEqual([
      { name: 'write-post' },
      { name: 'scrape-docs' },
      { name: 'write-post' },
    ]);
    expect(r1).toContain('"closed":1');
    expect(r2).toContain('"closed":1');
    expect(r3).toContain('"closed":1');
  });

  it('--all closes every group (the old default, now explicit)', async () => {
    const { sent } = mockBridge(() => ({ ok: true, data: { closed: 3, ungrouped: 1 } }));
    const { site, xcli } = makeMock();
    chromeBridge(xcli as never);

    await getCmd(site, 'finish')({ all: true }, {});

    const closes = sent().filter((s) => s.cmd === 'task-close');
    expect(closes).toHaveLength(1);
    expect(closes[0].args).toEqual({});
  });

  it('refuses an unknown --task and closes nothing', async () => {
    const { sent } = mockBridge((s) => (s.cmd === 'task-list' ? { ok: true, data: TASK_LIST } : { ok: true, data: {} }));
    const { site, xcli } = makeMock();
    chromeBridge(xcli as never);

    const r = JSON.stringify(await getCmd(site, 'finish')({ task: 'no-such-task' }, {}));

    expect(sent().some((s) => s.cmd === 'task-close')).toBe(false);
    expect(r).toContain('no-such-task');
    expect(r).toContain('scrape-docs');
  });

  it('rejects conflicting --all and --task together without closing anything', async () => {
    const { sent } = mockBridge(() => ({ ok: true, data: {} }));
    const { site, xcli } = makeMock();
    chromeBridge(xcli as never);

    const r = JSON.stringify(await getCmd(site, 'finish')({ all: true, task: 'write-post' }, {}));
    expect(sent()).toHaveLength(0);
    expect(r).toContain('false');
  });
});
