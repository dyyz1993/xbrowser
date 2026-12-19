/**
 * The 极云浏览器 manager client: config resolution, the endpoints, and the
 * errors a caller can act on. The API key must never leak into an error.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  cloudAccountInfo,
  createCloudSession,
  isCloudSessionLive,
  listCloudSessions,
  releaseCloudSession,
  resolveCloudConfig,
  toReachableWsEndpoint,
  type CloudFetch,
} from '../../src/cloud/manager.js';

// The tests must not read the real ~/.xbrowser/config.json: what the config says is decided per test.
const mockGetConfigValue = vi.hoisted(() => vi.fn<(key: string) => unknown>(() => undefined));
vi.mock('../../src/config.js', () => ({ getConfigValue: mockGetConfigValue }));

const KEY = 'sk-test-0123456789abcdef';
const CFG = { manager: 'http://192.0.2.10:3011', apiKey: KEY };

type Reply = { status: number; body: unknown };
type Step = Reply | Error;

/** The response a queued step stands for. */
function reply(step: Reply): Response {
  return new Response(JSON.stringify(step.body), { status: step.status, headers: { 'Content-Type': 'application/json' } });
}

/** The error `fn` throws — the test fails if it does not throw. */
function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the call to throw');
}

/** A fetch stand-in that answers the queued steps in order and records every call. */
function fetchSteps(...steps: Step[]): { impl: CloudFetch; calls: Array<{ url: string; method?: string; headers: Record<string, string>; body?: unknown }> } {
  const calls: Array<{ url: string; method?: string; headers: Record<string, string>; body?: unknown }> = [];
  const queue = [...steps];
  const impl: CloudFetch = async (input, init) => {
    calls.push({
      url: input,
      method: init?.method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const next = queue.shift();
    if (!next) throw new Error('unexpected extra fetch');
    if (next instanceof Error) throw next;
    return reply(next);
  };
  return { impl, calls };
}

/** What one machine answers; the URL starts with the machine's own address. */
type MachineAnswer = (url: string, init?: RequestInit) => Response | Promise<Response>;

/**
 * The same stand-in, with the calls that do not go to the manager — the machines asked where a session
 * is — answered by `machine`. Without it no machine can be reached.
 */
function machines(impl: CloudFetch, machine: MachineAnswer = () => { throw new Error('unreachable'); }): CloudFetch {
  return async (input, init) => (input.startsWith(CFG.manager) ? impl(input, init) : machine(input, init));
}

describe('resolveCloudConfig', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    mockGetConfigValue.mockReset();
    mockGetConfigValue.mockReturnValue(undefined);
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function notes(text: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'xb-cloud-notes-'));
    dirs.push(dir);
    const file = join(dir, 'agent-cloud.md');
    writeFileSync(file, text);
    return file;
  }

  /** What ~/.xbrowser/config.json says, as dotted keys */
  function config(values: Record<string, unknown>): void {
    mockGetConfigValue.mockImplementation((key: string) => values[key]);
  }

  it('takes the manager from the environment first and trims it', () => {
    vi.stubEnv('XBROWSER_CLOUD_API_KEY', KEY);
    vi.stubEnv('XBROWSER_CLOUD_MANAGER', 'http://nas.example:3011///');
    config({ 'cloud.manager': 'http://ignored.example:3011' });
    expect(resolveCloudConfig()).toEqual({ manager: 'http://nas.example:3011', apiKey: KEY });
  });

  it('takes the manager from cloud.manager in the config when the environment is silent', () => {
    vi.stubEnv('XBROWSER_CLOUD_API_KEY', KEY);
    vi.stubEnv('XBROWSER_CLOUD_MANAGER', '');
    config({ 'cloud.manager': 'http://nas.example:3011/' });
    expect(resolveCloudConfig().manager).toBe('http://nas.example:3011');
  });

  it('refuses to guess where the manager is when nothing says so', () => {
    vi.stubEnv('XBROWSER_CLOUD_API_KEY', KEY);
    vi.stubEnv('XBROWSER_CLOUD_MANAGER', '');
    expect(() => resolveCloudConfig()).toThrow(/config set cloud\.manager.*XBROWSER_CLOUD_MANAGER/);
  });

  it('ignores a config value that is not a string', () => {
    vi.stubEnv('XBROWSER_CLOUD_API_KEY', KEY);
    vi.stubEnv('XBROWSER_CLOUD_MANAGER', '');
    config({ 'cloud.manager': 42 });
    expect(() => resolveCloudConfig()).toThrow(/config set cloud\.manager/);
  });

  it('falls back to the default notes file when cloud.keyFile is not a string', () => {
    vi.stubEnv('XBROWSER_CLOUD_API_KEY', '');
    vi.stubEnv('XBROWSER_CLOUD_MANAGER', 'http://nas.example:3011');
    vi.stubEnv('XBROWSER_CLOUD_KEY_FILE', '');
    const home = mkdtempSync(join(tmpdir(), 'xb-cloud-home-'));
    dirs.push(home);
    mkdirSync(join(home, '.agents', 'private', 'playwright-manager'), { recursive: true });
    writeFileSync(join(home, '.agents', 'private', 'playwright-manager', 'agent-cloud.md'), `X-API-Key: ${KEY}\n`);
    vi.stubEnv('HOME', home);
    config({ 'cloud.keyFile': 42 });

    expect(resolveCloudConfig()).toEqual({ manager: 'http://nas.example:3011', apiKey: KEY });
  });

  it('reads the key from the notes file, in either written form', () => {
    vi.stubEnv('XBROWSER_CLOUD_API_KEY', '');
    vi.stubEnv('XBROWSER_CLOUD_MANAGER', 'http://nas.example:3011');
    vi.stubEnv('XBROWSER_CLOUD_KEY_FILE', notes(`# 账号\n- 用户名：\`agent-cloud\`\n- \`X-API-Key\`：\`${KEY}\`\n`));
    expect(resolveCloudConfig().apiKey).toBe(KEY);
    vi.stubEnv('XBROWSER_CLOUD_KEY_FILE', notes(`X-API-Key: ${KEY}\n`));
    expect(resolveCloudConfig().apiKey).toBe(KEY);
  });

  it('finds the key file named by cloud.keyFile in the config', () => {
    vi.stubEnv('XBROWSER_CLOUD_API_KEY', '');
    vi.stubEnv('XBROWSER_CLOUD_MANAGER', 'http://nas.example:3011');
    vi.stubEnv('XBROWSER_CLOUD_KEY_FILE', '');
    config({ 'cloud.keyFile': notes(`X-API-Key: ${KEY}\n`) });
    expect(resolveCloudConfig().apiKey).toBe(KEY);
  });

  it('says where to put the key when there is none, without echoing file contents', () => {
    vi.stubEnv('XBROWSER_CLOUD_API_KEY', '');
    vi.stubEnv('XBROWSER_CLOUD_MANAGER', 'http://nas.example:3011');
    const missing = join(tmpdir(), 'xb-no-such-notes', 'agent-cloud.md');
    vi.stubEnv('XBROWSER_CLOUD_KEY_FILE', missing);
    expect(() => resolveCloudConfig()).toThrow(/XBROWSER_CLOUD_API_KEY/);
    expect(() => resolveCloudConfig()).toThrow(missing);

    const noKey = notes('- 密码：`hunter2-hunter2-hunter2`\n');
    vi.stubEnv('XBROWSER_CLOUD_KEY_FILE', noKey);
    const err = captureError(() => resolveCloudConfig());
    expect(err.message).toMatch(/No X-API-Key found/);
    expect(err.message).not.toContain('hunter2');
  });
});

describe('toReachableWsEndpoint', () => {
  it('swaps the docker-internal host for the manager host and keeps port, path and query', () => {
    const { wsEndpoint, machinePort } = toReachableWsEndpoint('ws://192.168.224.4:8083?sessionId=abc', CFG.manager);
    expect(wsEndpoint).toBe('ws://192.0.2.10:8083?sessionId=abc');
    expect(machinePort).toBe(8083);
  });

  it('refuses an endpoint without a port — there would be no way in', () => {
    expect(() => toReachableWsEndpoint('ws://192.168.224.4/devtools/browser/1', CFG.manager)).toThrow(/without a port/);
  });
});

describe('createCloudSession', () => {
  it('sends only what is set, with the default viewport, authenticated, and returns a reachable endpoint', async () => {
    const created = { id: 'sess-1', status: 'created', browserWSEndpoint: 'ws://192.168.224.9:8082?sessionId=sess-1' };
    const f = fetchSteps({ status: 201, body: { success: true, data: created } });
    const info = await createCloudSession(CFG, { timezone: 'Asia/Shanghai' }, machines(f.impl));

    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({
      url: 'http://192.0.2.10:3011/api/sessions',
      method: 'POST',
      headers: { 'X-API-Key': KEY },
      body: { viewport: { width: 1920, height: 1080 }, timezone: 'Asia/Shanghai' },
    });
    expect(info).toMatchObject({ id: 'sess-1', wsEndpoint: 'ws://192.0.2.10:8082?sessionId=sess-1', machinePort: 8082, manager: CFG.manager });
  });

  it('passes a storage state through unchanged', async () => {
    const storageState = { cookies: [{ name: 'a', value: 'b', domain: 'example.com', path: '/' }], origins: [] };
    const f = fetchSteps({ status: 201, body: { success: true, data: { id: 's', browserWSEndpoint: 'ws://x:8083?sessionId=s' } } });
    await createCloudSession(CFG, { storageState }, f.impl);
    expect((f.calls[0].body as { storageState: unknown }).storageState).toEqual(storageState);
  });

  it('carries the proxy bypass list as one comma-separated string, only when it is set', async () => {
    const created = { id: 's', browserWSEndpoint: 'ws://x:8083?sessionId=s' };
    const proxied = fetchSteps({ status: 201, body: { success: true, data: created } });
    await createCloudSession(CFG, { proxy: 'http://192.0.2.4:7890' }, proxied.impl);
    const split = fetchSteps({ status: 201, body: { success: true, data: created } });
    await createCloudSession(CFG, { proxy: 'http://192.0.2.4:7890', proxyBypass: ['xiaohongshu.com', 'juejin.cn'] }, split.impl);
    const empty = fetchSteps({ status: 201, body: { success: true, data: created } });
    await createCloudSession(CFG, { proxyBypass: [] }, empty.impl);

    // the manager's field is a string: what the machine passes to --proxy-bypass-list as is
    expect(proxied.calls[0].body).not.toHaveProperty('proxyBypass');
    expect(split.calls[0].body).toMatchObject({ proxy: 'http://192.0.2.4:7890', proxyBypass: 'xiaohongshu.com,juejin.cn' });
    expect(empty.calls[0].body).not.toHaveProperty('proxyBypass');
  });

  it('reads the bypass back from the session detail, and reads nothing when no bypass was sent', async () => {
    const created = { id: 's', browserWSEndpoint: 'ws://x:8083?sessionId=s' };
    const proxied = fetchSteps(
      { status: 201, body: { success: true, data: created } },
      { status: 200, body: { success: true, data: { id: 's', options: { proxy: 'http://192.0.2.4:7890' } } } },
    );
    await createCloudSession(CFG, { proxy: 'http://192.0.2.4:7890' }, machines(proxied.impl));
    // the manager may echo the list in another order or case: the same hosts are the same bypass
    const split = fetchSteps(
      { status: 201, body: { success: true, data: created } },
      {
        status: 200,
        body: { success: true, data: { id: 's', options: { proxy: 'http://192.0.2.4:7890', proxyBypass: 'Juejin.cn, xiaohongshu.com' } } },
      },
    );
    const info = await createCloudSession(
      CFG,
      { proxy: 'http://192.0.2.4:7890', proxyBypass: ['xiaohongshu.com', 'juejin.cn'] },
      machines(split.impl),
    );

    expect(proxied.calls.map((c) => c.method)).toEqual(['POST']);
    expect(split.calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST http://192.0.2.10:3011/api/sessions', 'GET http://192.0.2.10:3011/api/sessions/s']);
    expect(info.id).toBe('s');
  });

  it('refuses the session and releases it when the manager dropped the bypass', async () => {
    const created = { id: 's', browserWSEndpoint: 'ws://x:8083?sessionId=s' };
    const f = fetchSteps(
      { status: 201, body: { success: true, data: created } },
      // what a manager older than proxyBypass on this route keeps: the proxy, without the bypass
      {
        status: 200,
        body: { success: true, data: { id: 's', options: { proxy: 'http://192.0.2.4:7890', viewport: { width: 1920, height: 1080 } } } },
      },
      { status: 200, body: { success: true, data: {} } },
    );
    await expect(createCloudSession(CFG, { proxy: 'http://192.0.2.4:7890', proxyBypass: ['xiaohongshu.com'] }, f.impl)).rejects.toThrow(
      /dropped proxyBypass.*unset cloud\.proxyBypass/,
    );
    expect(f.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST http://192.0.2.10:3011/api/sessions',
      'GET http://192.0.2.10:3011/api/sessions/s',
      'POST http://192.0.2.10:3011/api/sessions/s/release',
    ]);
  });

  it('still refuses, with the same message, when the refused session cannot be released', async () => {
    const f = fetchSteps(
      { status: 201, body: { success: true, data: { id: 's', browserWSEndpoint: 'ws://x:8083?sessionId=s' } } },
      { status: 200, body: { success: true, data: { id: 's', options: {} } } },
      new Error('release ECONNRESET'),
    );
    await expect(createCloudSession(CFG, { proxyBypass: ['xiaohongshu.com'] }, f.impl)).rejects.toThrow(/dropped proxyBypass/);
  });

  it('refuses a manager that kept another bypass than the one sent', async () => {
    const f = fetchSteps(
      { status: 201, body: { success: true, data: { id: 's', browserWSEndpoint: 'ws://x:8083?sessionId=s' } } },
      { status: 200, body: { success: true, data: { id: 's', options: { proxyBypass: 'example.com' } } } },
      { status: 200, body: { success: true, data: {} } },
    );
    await expect(createCloudSession(CFG, { proxyBypass: ['xiaohongshu.com'] }, f.impl)).rejects.toThrow(
      /another proxyBypass.*example\.com.*xiaohongshu\.com/,
    );
  });

  it('keeps the session when the detail says nothing either way', async () => {
    const created = { id: 's', browserWSEndpoint: 'ws://x:8083?sessionId=s' };
    const shapes: Step[] = [
      { status: 200, body: { success: true, data: { id: 's' } } }, // no options
      { status: 200, body: { success: true, data: created } }, // a detail that answers like the create reply
      { status: 500, body: { success: false, message: 'boom' } }, // the detail itself fails
      new Error('detail ECONNRESET'),
    ];
    for (const shape of shapes) {
      const f = fetchSteps({ status: 201, body: { success: true, data: created } }, shape);
      await expect(createCloudSession(CFG, { proxyBypass: ['xiaohongshu.com'] }, f.impl)).resolves.toMatchObject({ id: 's' });
    }
  });

  it('turns the manager refusals into messages a caller can act on', async () => {
    const cases: Array<[Step, RegExp]> = [
      [{ status: 401, body: { success: false, message: '无效的 API Key' } }, /rejected the API key.*无效的 API Key/],
      [{ status: 402, body: { success: false, message: '点数不足' } }, /out of credits.*点数不足/],
      [{ status: 429, body: { success: false, message: 'Session limit reached' } }, /session limit reached/],
      [{ status: 400, body: { success: false, message: '包含未知字段: args' } }, /HTTP 400.*包含未知字段: args/],
    ];
    for (const [step, pattern] of cases) {
      const f = fetchSteps(step);
      await expect(createCloudSession(CFG, {}, f.impl)).rejects.toThrow(pattern);
    }
  });

  it('reports an unreachable manager and never puts the key in the message', async () => {
    const f = fetchSteps(new Error('connect ECONNREFUSED 192.0.2.10:3011'));
    const err = await createCloudSession(CFG, {}, f.impl).then(
      () => { throw new Error('expected the manager to be unreachable'); },
      (e: Error) => e,
    );
    expect(err.message).toMatch(/manager unreachable at http:\/\/192\.0\.2\.10:3011 .*ECONNREFUSED/);
    expect(err.message).not.toContain(KEY);
  });

  it('refuses a reply without a session to use', async () => {
    const f = fetchSteps({ status: 201, body: { success: true, data: { id: 'x' } } });
    await expect(createCloudSession(CFG, {}, f.impl)).rejects.toThrow(/did not return a session id/);
  });
});

describe('createCloudSession: the address the session is at', () => {
  // a machine on the LAN, named by its own address (nas-1, 2026-12-19)
  const LAN_MACHINE = 'ws://192.168.0.33:8082?sessionId=s';
  // a machine on the manager's own host, named by its docker address
  const DOCKER_MACHINE = 'ws://192.168.224.9:8082?sessionId=s';
  const MANAGER_HOST = 'ws://192.0.2.10:8082?sessionId=s';
  const created = (browserWSEndpoint: string): Step => ({ status: 201, body: { success: true, data: { id: 's', browserWSEndpoint } } });
  // what a machine's HTTP side answers to /json/version: the browser for its own session, nothing for any other
  const holds: Reply = { status: 200, body: { Browser: 'Chrome/159.0.8154.107' } };
  const notHere: Reply = { status: 404, body: { error: 'session_not_found', message: '会话不存在或已结束，请重新创建会话' } };

  it('takes the endpoint as the manager returned it when that machine holds the session', async () => {
    const f = fetchSteps(created(LAN_MACHINE));
    const asked: string[] = [];
    const info = await createCloudSession(
      CFG,
      {},
      machines(f.impl, (url) => {
        asked.push(url);
        return reply(url.startsWith('http://192.168.0.33:8082/') ? holds : notHere);
      }),
    );

    expect(info.wsEndpoint).toBe(LAN_MACHINE);
    expect(info.machinePort).toBe(8082);
    // nothing in the two addresses tells which one holds the session: both are asked
    expect(asked.sort()).toEqual(['http://192.0.2.10:8082/json/version?sessionId=s', 'http://192.168.0.33:8082/json/version?sessionId=s']);
  });

  it('still swaps in the manager host for a machine there that is named by its docker address', async () => {
    const f = fetchSteps(created(DOCKER_MACHINE));
    const info = await createCloudSession(CFG, {}, machines(f.impl, (url) => reply(url.startsWith('http://192.0.2.10:8082/') ? holds : notHere)));

    expect(info.wsEndpoint).toBe(MANAGER_HOST);
  });

  it('does not wait for an address that never answers once another machine has the session', async () => {
    const f = fetchSteps(created(DOCKER_MACHINE));
    let giveUp: () => void = () => { throw new Error('nothing is hanging'); };
    const hanging = new Promise<Response>((_resolve, reject) => { giveUp = () => reject(new Error('connect ETIMEDOUT')); });
    const info = await createCloudSession(CFG, {}, machines(f.impl, (url) => (url.startsWith('http://192.0.2.10:8082/') ? reply(holds) : hanging)));

    expect(info.wsEndpoint).toBe(MANAGER_HOST);
    giveUp();
  });

  it('carries the API key to the manager only', async () => {
    const f = fetchSteps(created(LAN_MACHINE));
    const machineHeaders: Array<Record<string, string> | undefined> = [];
    await createCloudSession(
      CFG,
      {},
      machines(f.impl, (_url, init) => {
        machineHeaders.push(init?.headers as Record<string, string> | undefined);
        return reply(holds);
      }),
    );

    expect(f.calls[0].headers['X-API-Key']).toBe(KEY);
    expect(machineHeaders).toHaveLength(2);
    expect(machineHeaders.every((headers) => headers === undefined || !('X-API-Key' in headers))).toBe(true);
  });

  it('keeps to the rewrite when no machine answers, whether they say the session is not there or cannot be reached', async () => {
    const notThere = fetchSteps(created(LAN_MACHINE));
    expect((await createCloudSession(CFG, {}, machines(notThere.impl, () => reply(notHere)))).wsEndpoint).toBe(MANAGER_HOST);

    const unreachable = fetchSteps(created(LAN_MACHINE));
    expect((await createCloudSession(CFG, {}, machines(unreachable.impl))).wsEndpoint).toBe(MANAGER_HOST);
  });

  it('asks nothing when the endpoint already names the manager host', async () => {
    const f = fetchSteps(created(MANAGER_HOST));
    let asked = 0;
    const info = await createCloudSession(
      CFG,
      {},
      machines(f.impl, () => {
        asked += 1;
        return reply(holds);
      }),
    );

    expect(info.wsEndpoint).toBe(MANAGER_HOST);
    expect(asked).toBe(0);
  });
});

describe('releaseCloudSession', () => {
  it('releases by id and reports true', async () => {
    const f = fetchSteps({ status: 200, body: { success: true, data: { id: 'sess-1', status: 'disconnected' }, message: '会话已释放' } });
    expect(await releaseCloudSession(CFG, 'sess-1', f.impl)).toBe(true);
    expect(f.calls[0]).toMatchObject({ url: 'http://192.0.2.10:3011/api/sessions/sess-1/release', method: 'POST' });
  });

  it('reports false, not an error, when the manager no longer knows the session', async () => {
    const f = fetchSteps({ status: 404, body: { success: false, message: '会话不存在' } });
    expect(await releaseCloudSession(CFG, 'gone', f.impl)).toBe(false);
  });
});

describe('listCloudSessions / cloudAccountInfo', () => {
  it('lists the account sessions newest first as the manager returns them', async () => {
    const items = [
      { id: 'a', status: 'connected', credits_used: 3 },
      { id: 'b', status: 'disconnected', credits_used: 1 },
    ];
    const f = fetchSteps({ status: 200, body: { success: true, data: { items, total: 2 } } });
    expect(await listCloudSessions(CFG, f.impl)).toEqual(items);
    expect(f.calls[0].url).toBe('http://192.0.2.10:3011/api/sessions?limit=200');
  });

  it('tells live sessions (created or connected) from finished ones', () => {
    expect(isCloudSessionLive({ id: 'a', status: 'created' })).toBe(true);
    expect(isCloudSessionLive({ id: 'a', status: 'connected' })).toBe(true);
    expect(isCloudSessionLive({ id: 'a', status: 'disconnected' })).toBe(false);
    expect(isCloudSessionLive({ id: 'a', status: 'error' })).toBe(false);
  });

  it('returns the account without fields that are not asked for', async () => {
    const f = fetchSteps({ status: 200, body: { success: true, data: { id: 103, username: 'agent-cloud', credits: 9999964, api_key: KEY, email: 'x@y' } } });
    expect(await cloudAccountInfo(CFG, f.impl)).toEqual({ id: 103, username: 'agent-cloud', credits: 9999964 });
  });
});
