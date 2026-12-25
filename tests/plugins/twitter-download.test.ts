import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const execFileMock = vi.fn();
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFile: execFileMock };
});

const plugin = (await import('../../.xcli/plugins/twitter/index.ts')).default;

type Handler = (params: Record<string, unknown>, ctx?: unknown) => Promise<{ success: boolean; message?: string; data?: Record<string, unknown>; tips?: unknown }>;

const mockSite = { command: vi.fn(), login: vi.fn(), logout: vi.fn() };
const mockXCLI = { createSite: vi.fn(() => mockSite) };
const YT = '/fake/bin/yt-dlp';
const envBackup: Record<string, string | undefined> = {};

const tweetInfo = {
  id: '2136162208442970203',
  title: 'cakeHU - demo',
  description: 'a demo tweet',
  uploader: 'cakeHU',
  uploader_id: 'hchunchun4',
  like_count: 75,
  repost_count: 11,
  comment_count: 14,
  view_count: 8066,
  duration: 88.3,
  timestamp: 1798627200,
  thumbnail: 'https://pbs.twimg.com/thumb.jpg',
  formats: [
    { format_id: 'audio', vcodec: 'none', width: null, height: null },
    { format_id: 'small', vcodec: 'h264', width: 412, height: 360 },
    { format_id: 'big', vcodec: 'h264', width: 1368, height: 1194 },
  ],
};

/** 模拟 execFile：按参数区分「取信息」和「下载」两次调用。 */
function mockYtdlp(options: { info?: unknown; onDownload?: (outBase: string) => void } = {}): void {
  execFileMock.mockImplementation((file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
    const child = { stdin: { destroy: vi.fn() } };
    const outArg = args[args.indexOf('-o') + 1] as string | undefined;
    queueMicrotask(() => {
      if (args.includes('--dump-single-json')) cb(null, JSON.stringify(options.info ?? tweetInfo) + '\n', '');
      else if (args.includes('--proxy') === false && file === '/fake/bin/needs-proxy') cb(Object.assign(new Error('x'), { stderr: 'ERROR: Unable to download webpage' }), '', 'ERROR: Unable to download webpage');
      else {
        options.onDownload?.(String(outArg).replace(/\.%\(ext\)s$/, ''));
        cb(null, '', '');
      }
    });
    return child;
  });
}

function handler(): Handler {
  const call = mockSite.command.mock.calls.find((c: unknown[]) => c[0] === 'download')!;
  return call[1].handler as Handler;
}

describe('twitter plugin · download command', () => {
  let tmp: string;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of ['XBROWSER_TWITTER_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HOME']) {
      envBackup[key] = process.env[key];
      delete process.env[key];
    }
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twitter-dl-'));
    mockYtdlp({ onDownload: (outBase) => fs.writeFileSync(`${outBase}.mp4`, 'video-bytes') });
    plugin(mockXCLI as unknown as Parameters<typeof plugin>[0]);
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('is registered after search-image as a browser-free command', () => {
    const names = mockSite.command.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(names).toContain('download');
    const cmd = mockSite.command.mock.calls.find((c: unknown[]) => c[0] === 'download')![1];
    expect(cmd.scope).toBe('cli');
    expect(cmd.loginRequired).toBe('none');
    expect(cmd.description).toContain('视频');
    expect(Object.keys(cmd.parameters.shape)).toEqual(['url', 'output', 'proxy', 'ytdlp', 'timeout']);
  });

  it.each([
    'https://x.com/hchunchun4/status/2136162208442970203',
    'https://twitter.com/hchunchun4/status/2136162208442970203?s=20',
    'x.com/hchunchun4/status/2136162208442970203',
    'https://mobile.x.com/hchunchun4/status/2136162208442970203',
    '2136162208442970203',
    '  2136162208442970203  ',
  ])('accepts %s', async (url) => {
    const result = await handler()({ url, ytdlp: YT, output: path.join(tmp, 'a.mp4') });
    expect(result.success).toBe(true);
    expect(result.data?.tweetId).toBe('2136162208442970203');
  });

  it.each([
    'https://www.youtube.com/watch?v=abc',
    'https://example.com/status/123',
    'not a tweet',
  ])('rejects %s without running yt-dlp', async (url) => {
    const result = await handler()({ url, ytdlp: YT });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/推文 ID|X\/Twitter/);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('downloads the best video into mp4 and returns tweet metadata', async () => {
    const out = path.join(tmp, 'demo.mp4');
    const result = await handler()({ url: 'https://x.com/hchunchun4/status/2136162208442970203', ytdlp: YT, output: out, proxy: 'http://127.0.0.1:7890' });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      file: out,
      bytes: 11,
      width: 1368,
      height: 1194,
      duration: 88.3,
      uploader: 'cakeHU',
      uploaderId: 'hchunchun4',
      likeCount: 75,
      repostCount: 11,
      replyCount: 14,
      viewCount: 8066,
      proxyUsed: true,
      url: 'https://x.com/hchunchun4/status/2136162208442970203',
    });
    expect(result.data?.uploadDate).toBe(new Date(1798627200 * 1000).toISOString());

    const downloadCall = execFileMock.mock.calls.find((c: unknown[]) => (c[1] as string[]).includes('--merge-output-format'))!;
    const args = downloadCall[1] as string[];
    expect(downloadCall[0]).toBe(YT);
    expect(args).toEqual(expect.arrayContaining([
      '--no-playlist', '-f', 'bv*+ba/b', '--merge-output-format', 'mp4',
      '--proxy', 'http://127.0.0.1:7890',
      // 下到带进程号的临时名，成功后才改成目标名
      '-o', `${path.join(tmp, 'demo')}.download-${process.pid}.%(ext)s`,
      'https://x.com/i/status/2136162208442970203',
    ]));
    // 临时文件已改名成目标文件，目录里不留下载中间物
    expect(fs.readdirSync(tmp).filter((name) => name.includes('.download-'))).toEqual([]);
    // 子进程的 stdin 必须被关掉，否则 CLI 会等读到 EOF
    expect(execFileMock.mock.results[0].value.stdin.destroy).toHaveBeenCalled();
    expect(JSON.stringify(result.tips)).toContain('1368x1194');
  });

  it('writes to output/twitter/<id>.mp4 when no output is given', async () => {
    const cwd = process.cwd();
    vi.spyOn(process, 'cwd').mockReturnValue(tmp);
    try {
      const result = await handler()({ url: '2136162208442970203', ytdlp: YT });
      expect(result.success).toBe(true);
      expect(result.data?.file).toBe(path.join('output', 'twitter', '2136162208442970203.mp4'));
      fs.rmSync(path.join(cwd, 'output', 'twitter'), { recursive: true, force: true });
    } finally {
      vi.restoreAllMocks();
      expect(process.cwd()).toBe(cwd);
    }
  });

  it('replaces a stale file already sitting at the target path', async () => {
    const out = path.join(tmp, 'stale.mp4');
    fs.writeFileSync(out, 'leftover-from-an-earlier-run');
    const result = await handler()({ url: '2136162208442970203', ytdlp: YT, output: out });
    expect(result.success).toBe(true);
    expect(fs.readFileSync(out, 'utf8')).toBe('video-bytes');
    expect(result.data?.bytes).toBe(11);
  });

  it('fails when the downloaded file is empty', async () => {
    mockYtdlp({ onDownload: (outBase) => fs.writeFileSync(`${outBase}.mp4`, '') });
    const out = path.join(tmp, 'empty.mp4');
    const result = await handler()({ url: '2136162208442970203', ytdlp: YT, output: out });
    expect(result.success).toBe(false);
    expect(result.message).toContain('空的');
  });

  it('reads the proxy from XBROWSER_TWITTER_PROXY, then HTTPS_PROXY', async () => {
    process.env.XBROWSER_TWITTER_PROXY = 'http://10.0.0.1:1';
    process.env.HTTPS_PROXY = 'http://10.0.0.2:2';
    const out = path.join(tmp, 'b.mp4');
    const first = await handler()({ url: '2136162208442970203', ytdlp: YT, output: out });
    expect(first.data?.proxyUsed).toBe(true);
    const call = execFileMock.mock.calls.find((c: unknown[]) => (c[1] as string[]).includes('--proxy'))!;
    expect((call[1] as string[])[(call[1] as string[]).indexOf('--proxy') + 1]).toBe('http://10.0.0.1:1');
    vi.clearAllMocks();
    plugin(mockXCLI as unknown as Parameters<typeof plugin>[0]);
    delete process.env.XBROWSER_TWITTER_PROXY;
    await handler()({ url: '2136162208442970203', ytdlp: YT, output: path.join(tmp, 'c.mp4') });
    const second = execFileMock.mock.calls.find((c: unknown[]) => (c[1] as string[]).includes('--proxy'))!;
    expect((second[1] as string[])[(second[1] as string[]).indexOf('--proxy') + 1]).toBe('http://10.0.0.2:2');
  });

  it('fails without downloading when the tweet has no video', async () => {
    mockYtdlp({ info: { ...tweetInfo, formats: [] } });
    const result = await handler()({ url: '2136162208442970203', ytdlp: YT, output: path.join(tmp, 'd.mp4') });
    expect(result.success).toBe(false);
    expect(result.message).toContain('没有视频');
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(tmp, 'd.mp4'))).toBe(false);
  });

  it('explains how to install when yt-dlp is missing', async () => {
    execFileMock.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
      const err = Object.assign(new Error('spawn yt-dlp ENOENT'), { code: 'ENOENT' });
      queueMicrotask(() => cb(err));
      return { stdin: { destroy: vi.fn() } };
    });
    const result = await handler()({ url: '2136162208442970203' });
    expect(result.success).toBe(false);
    expect(result.message).toContain('找不到 yt-dlp');
  });

  it('suggests a proxy when x.com cannot be reached', async () => {
    const result = await handler()({ url: '2136162208442970203', ytdlp: '/fake/bin/needs-proxy' });
    expect(result.success).toBe(false);
    expect(result.message).toContain('--proxy');
  });

  it('reports a timeout instead of hanging', async () => {
    execFileMock.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
      queueMicrotask(() => cb(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' })));
      return { stdin: { destroy: vi.fn() } };
    });
    const result = await handler()({ url: '2136162208442970203', ytdlp: YT });
    expect(result.success).toBe(false);
    expect(result.message).toContain('超时');
  });
});
