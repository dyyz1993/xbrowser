import { describe, it, expect, vi, beforeEach } from 'vitest';
import weread from '../../.xcli/plugins/weread/index.js';

function makeMock() {
  const mockSite = { command: vi.fn(), login: vi.fn(), logout: vi.fn() };
  const mockXcli = { createSite: vi.fn(() => mockSite) };
  return { mockSite, mockXcli };
}
function getCmd(site: any, name: string) {
  const call = site.command.mock.calls.find((c: unknown[]) => c[0] === name);
  if (!call) throw new Error(`${name} not registered`);
  return call[1].handler;
}

describe('weread', () => {
  let site: any, xcli: any;
  beforeEach(() => {
    vi.clearAllMocks();
    ({ mockSite: site, mockXcli: xcli } = makeMock());
    weread(xcli);
  });
  it('createSite 参数正确', () => {
    expect(xcli.createSite).toHaveBeenCalledWith(expect.objectContaining({ name: 'weread' }));
  });
  it('search 返回图书列表', async () => {
    const page = {
      goto: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => [{ bookId: 'wr123', title: '三体', author: '刘慈欣', intro: '科幻小说', cover: 'https://cover.jpg' }]),
    };
    const r = await getCmd(site, 'search')({ query: '三体', limit: 20 }, { page });
    expect(JSON.stringify(r)).toContain('三体');
  });
  it('无结果返回 fail', async () => {
    const page = {
      goto: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => []),
    };
    const r = await getCmd(site, 'search')({ query: 'none', limit: 20 }, { page });
    expect(JSON.stringify(r)).toContain('未找到');
  });
});
