/**
 * #558 —— 过期元素引用识别与防误操作回归测试。
 *
 * 覆盖：
 * - 共享 session 双调用方：列表重排 + 第二次观察后，第一轮的 e1 / obs-1:e1 绝不静默改绑到 B
 * - 第二次观察前（位置选择器已被重排）：nodeToken / recordKey 核验在点击前拦截（B=0）
 * - 虚拟列表复用 DOM 节点（同 nodeToken、不同 recordKey）→ stale_record（B=0）
 * - 旧节点删除再创建（同 selector、新 nodeToken）→ stale_node（B=0）
 * - 文档导航（docToken 变化）→ stale_document（B=0）
 * - 元素删除 + 新元素顶位后刷新观察：旧 ref 退役不复用，提交旧 ref 返回可机读 stale_ref（B=0）
 * - 显式业务前提（expectRecord / expectText）核验
 * - 局部观察（root）不擦除或改绑范围外的既有引用
 * - CLI resolveRefParams（@e1 / @obs-1:e1）同样拦截过期引用，单客户端最新短 ref 保持便捷
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page } from '../../src/browser-shim.js';
import { actOnPage, observePage } from '../../src/runtime/agent-runtime.js';
import { clearAllRefs } from '../../src/runtime/ref-store.js';
import { resolveRefParams, StaleRefError } from '../../src/utils/resolve-selector.js';

interface FakeNode {
  selector: string;
  role: string;
  name: string;
  tag: string;
  nodeToken: string;
  recordKey?: string;
}

interface FakePageState {
  url: string;
  docToken: string;
  screenHash: string;
  nodes: FakeNode[];
  clicks: string[];
}

function makeFakePage(state: FakePageState): Page {
  return {
    title: vi.fn().mockResolvedValue('Drafts'),
    url: vi.fn(() => state.url),
    evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
      // 1. observePage
      if (arg && typeof arg === 'object' && 'includeHidden' in (arg as Record<string, unknown>)) {
        const root = (arg as { root?: string }).root;
        const filtered = root
          ? state.nodes.filter((n) => n.selector.startsWith(root))
          : state.nodes;
        return {
          screenHash: state.screenHash,
          docToken: state.docToken,
          more: 0,
          rootMissing: false,
          targets: filtered.map((n) => ({
            selector: n.selector,
            role: n.role,
            name: n.name,
            tag: n.tag,
            enabled: true,
            editable: false,
            nodeToken: n.nodeToken,
            ...(n.recordKey ? { recordKey: n.recordKey } : {}),
          })),
        };
      }
      // 2. actionability / identity verification
      if (arg && typeof arg === 'object' && 'selector' in (arg as Record<string, unknown>)) {
        const check = arg as {
          selector: string;
          expectedDocToken?: string;
          expectedNodeToken?: string;
          expectedRecordKey?: string;
          expectRecord?: string;
          expectText?: string;
        };
        if (check.expectedDocToken && check.expectedDocToken !== state.docToken) {
          return { ok: false, reason: 'stale_document' };
        }
        const node = state.nodes.find((n) => n.selector === check.selector);
        if (!node) return { ok: false, reason: 'not_found' };
        if (check.expectedNodeToken && check.expectedNodeToken !== node.nodeToken) {
          return { ok: false, reason: 'stale_node' };
        }
        if (check.expectedRecordKey && check.expectedRecordKey !== node.recordKey) {
          return { ok: false, reason: 'stale_record' };
        }
        if (check.expectRecord && node.recordKey !== check.expectRecord) {
          return { ok: false, reason: 'precondition_failed' };
        }
        if (check.expectText && !node.name.includes(check.expectText)) {
          return { ok: false, reason: 'precondition_failed' };
        }
        return { ok: true };
      }
      // 3. legacy string selector actionability (pre-fix path)
      if (typeof arg === 'string') {
        const node = state.nodes.find((n) => n.selector === arg);
        return node ? { ok: true } : { ok: false, reason: 'not_found' };
      }
      // 4. getPageScreenHash
      return state.screenHash;
    }),
    locator: vi.fn((selector: string) => ({
      first: () => ({
        click: vi.fn(async () => {
          const hit = state.nodes.find((n) => n.selector === selector);
          state.clicks.push(hit?.recordKey ?? selector);
        }),
      }),
    })),
  } as unknown as Page;
}

describe('stale element ref detection & stable identity (#558)', () => {
  beforeEach(() => {
    clearAllRefs();
  });

  it('reordered list + second observation never silently rebinds e1 from A to B (shared session, two consumers)', async () => {
    const state: FakePageState = {
      url: 'https://example.test/drafts',
      docToken: 'doc-1',
      screenHash: 'hash-1',
      nodes: [
        { selector: '#A', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n1', recordKey: 'draft-A' },
        { selector: '#B', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n2', recordKey: 'draft-B' },
      ],
      clicks: [],
    };
    const page = makeFakePage(state);

    // Consumer 1 observes: e1 -> #A, e2 -> #B
    const obs1 = await observePage(page, 'shared');
    expect(obs1.observationId).toBe('obs-1');
    expect(obs1.targets[0]).toMatchObject({ ref: 'e1', selector: '#A' });

    // List reorders to [B, A], Consumer 2 observes
    state.nodes = [state.nodes[1], state.nodes[0]];
    state.screenHash = 'hash-2';
    const obs2 = await observePage(page, 'shared');
    expect(obs2.observationId).toBe('obs-2');
    // 修复前：obs2 按新顺序编号，把 e1 静默改绑成了 #B
    expect(obs2.targets.find((t) => t.selector === '#A')?.ref).toBe('e1');
    expect(obs2.targets.find((t) => t.selector === '#B')?.ref).toBe('e2');

    // Consumer 1 submits its Round-1 bare ref e1 -> MUST hit A, never B
    const res1 = await actOnPage(page, 'shared', { action: 'click', ref: 'e1' });
    expect(res1.success).toBe(true);
    expect(state.clicks).toEqual(['draft-A']);

    // Observation-qualified ref (@obs-1:e1) also hits A cleanly
    const res2 = await actOnPage(page, 'shared', { action: 'click', ref: '@obs-1:e1' });
    expect(res2.success).toBe(true);
    expect(state.clicks).toEqual(['draft-A', 'draft-A']);
  });

  it('rejects stale positional ref BEFORE second observation when list reorders (B gets 0 writes)', async () => {
    const state: FakePageState = {
      url: 'https://example.test/drafts',
      docToken: 'doc-1',
      screenHash: 'hash-1',
      nodes: [
        { selector: 'li:nth-of-type(1) > button', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n1', recordKey: 'draft-A' },
        { selector: 'li:nth-of-type(2) > button', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n2', recordKey: 'draft-B' },
      ],
      clicks: [],
    };
    const page = makeFakePage(state);

    await observePage(page, 'shared');

    // List reorders BEFORE anyone observes again: position 1 now holds B (n2 / draft-B)
    state.nodes = [
      { selector: 'li:nth-of-type(1) > button', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n2', recordKey: 'draft-B' },
      { selector: 'li:nth-of-type(2) > button', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n1', recordKey: 'draft-A' },
    ];
    state.screenHash = 'hash-2';

    const res = await actOnPage(page, 'shared', { action: 'click', ref: 'e1' });
    expect(res.success).toBe(false);
    expect(res.stale).toBe(true);
    expect(res.reason).toBe('stale_ref');
    expect(res.staleReason).toBe('stale_node');
    expect(state.clicks).toEqual([]);
  });

  it('detects virtual-list DOM reuse (same nodeToken, different recordKey) and refuses to write B', async () => {
    const state: FakePageState = {
      url: 'https://example.test/drafts',
      docToken: 'doc-1',
      screenHash: 'hash-1',
      nodes: [
        { selector: '#row-0 button', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n1', recordKey: 'draft-A' },
      ],
      clicks: [],
    };
    const page = makeFakePage(state);
    await observePage(page, 'shared');

    // Virtual list reuses the exact same DOM node n1 to display draft-B
    state.nodes[0].recordKey = 'draft-B';
    state.screenHash = 'hash-2';

    const res = await actOnPage(page, 'shared', { action: 'click', ref: 'e1' });
    expect(res.success).toBe(false);
    expect(res.stale).toBe(true);
    expect(res.reason).toBe('stale_ref');
    expect(res.staleReason).toBe('stale_record');
    expect(state.clicks).toEqual([]);
  });

  it('detects removed-and-recreated DOM node and document navigation', async () => {
    const state: FakePageState = {
      url: 'https://example.test/drafts',
      docToken: 'doc-1',
      screenHash: 'hash-1',
      nodes: [
        { selector: '#save', role: 'button', name: 'Save', tag: 'button', nodeToken: 'n1', recordKey: 'draft-A' },
      ],
      clicks: [],
    };
    const page = makeFakePage(state);
    await observePage(page, 'shared');

    // Node deleted and recreated (new nodeToken)
    state.nodes[0].nodeToken = 'n9';
    const recreated = await actOnPage(page, 'shared', { action: 'click', ref: 'e1' });
    expect(recreated).toMatchObject({ success: false, stale: true, reason: 'stale_ref', staleReason: 'stale_node' });

    // Document navigated (new docToken)
    state.docToken = 'doc-2';
    state.nodes[0].nodeToken = 'n1';
    const navigated = await actOnPage(page, 'shared', { action: 'click', ref: 'e1' });
    expect(navigated).toMatchObject({ success: false, stale: true, reason: 'stale_ref', staleReason: 'stale_document' });
    expect(state.clicks).toEqual([]);
  });

  it('retires deleted refs on re-observe instead of reassigning them to newly inserted records', async () => {
    const state: FakePageState = {
      url: 'https://example.test/drafts',
      docToken: 'doc-1',
      screenHash: 'hash-1',
      nodes: [
        { selector: '#A', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n1', recordKey: 'draft-A' },
        { selector: '#B', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n2', recordKey: 'draft-B' },
      ],
      clicks: [],
    };
    const page = makeFakePage(state);
    await observePage(page, 'shared');

    // A is deleted, C is inserted at position 0
    state.nodes = [
      { selector: '#C', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n3', recordKey: 'draft-C' },
      { selector: '#B', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n2', recordKey: 'draft-B' },
    ];
    state.screenHash = 'hash-2';
    const obs2 = await observePage(page, 'shared');
    expect(obs2.targets.find((t) => t.selector === '#B')?.ref).toBe('e2');
    expect(obs2.targets.find((t) => t.selector === '#C')?.ref).toBe('e3');

    // Old e1 is retired — NOT bound to #C!
    const res = await actOnPage(page, 'shared', { action: 'click', ref: 'e1' });
    expect(res.success).toBe(false);
    expect(res.stale).toBe(true);
    expect(res.reason).toBe('stale_ref');
    expect(state.clicks).toEqual([]);
  });

  it('enforces explicit business preconditions (expectRecord / expectText)', async () => {
    const state: FakePageState = {
      url: 'https://example.test/drafts',
      docToken: 'doc-1',
      screenHash: 'hash-1',
      nodes: [
        { selector: '#A', role: 'button', name: 'Edit Draft A', tag: 'button', nodeToken: 'n1', recordKey: 'draft-A' },
      ],
      clicks: [],
    };
    const page = makeFakePage(state);
    await observePage(page, 'shared');

    const failRec = await actOnPage(page, 'shared', { action: 'click', ref: 'e1', expectRecord: 'draft-B' });
    expect(failRec).toMatchObject({ success: false, reason: 'precondition_failed' });
    expect(state.clicks).toEqual([]);

    const okRec = await actOnPage(page, 'shared', { action: 'click', ref: 'e1', expectRecord: 'draft-A', expectText: 'Draft A' });
    expect(okRec.success).toBe(true);
    expect(state.clicks).toEqual(['draft-A']);
  });

  it('partial observation (--selector root) preserves existing refs outside that root', async () => {
    const state: FakePageState = {
      url: 'https://example.test/drafts',
      docToken: 'doc-1',
      screenHash: 'hash-1',
      nodes: [
        { selector: '#list #A', role: 'button', name: 'Edit A', tag: 'button', nodeToken: 'n1', recordKey: 'draft-A' },
        { selector: '#toolbar #refresh', role: 'button', name: 'Refresh', tag: 'button', nodeToken: 'n2', recordKey: 'toolbar' },
      ],
      clicks: [],
    };
    const page = makeFakePage(state);
    await observePage(page, 'shared');

    // Consumer 2 performs a partial observation scoped to #toolbar
    const partial = await observePage(page, 'shared', { root: '#toolbar' });
    expect(partial.targets).toHaveLength(1);
    expect(partial.targets[0]).toMatchObject({ ref: 'e2', selector: '#toolbar #refresh' });

    // Consumer 1's e1 outside #toolbar is STILL intact and clickable
    const res = await actOnPage(page, 'shared', { action: 'click', ref: 'e1' });
    expect(res.success).toBe(true);
    expect(state.clicks).toEqual(['draft-A']);
  });

  it('CLI resolveRefParams supports @obs-1:e1, keeps @e1 convenient, and throws StaleRefError on stale/retired refs', async () => {
    const state: FakePageState = {
      url: 'https://example.test/drafts',
      docToken: 'doc-1',
      screenHash: 'hash-1',
      nodes: [
        { selector: 'li:nth-of-type(1) > button', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n1', recordKey: 'draft-A' },
      ],
      clicks: [],
    };
    const page = makeFakePage(state);
    await observePage(page, 'shared');

    // Fresh short ref works
    const fresh = await resolveRefParams(page, { selector: '@e1' }, ['selector'], undefined, 'shared');
    expect(fresh.params.selector).toBe('li:nth-of-type(1) > button');

    // Observation-qualified ref works
    const qual = await resolveRefParams(page, { selector: '@obs-1:e1' }, ['selector'], undefined, 'shared');
    expect(qual.params.selector).toBe('li:nth-of-type(1) > button');

    // Reorder happens: same selector now holds B (n2 / draft-B) -> StaleRefError!
    state.nodes[0] = { selector: 'li:nth-of-type(1) > button', role: 'button', name: 'Edit', tag: 'button', nodeToken: 'n2', recordKey: 'draft-B' };
    await expect(
      resolveRefParams(page, { selector: '@e1' }, ['selector'], undefined, 'shared'),
    ).rejects.toBeInstanceOf(StaleRefError);
  });
});
