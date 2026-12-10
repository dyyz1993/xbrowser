import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SKILL_DIR_NAME,
  listSkillFiles,
  resolvePackageRoot,
  runSkillCommand,
  skillDirFrom,
  skillDirUnder,
  stripFrontMatter,
} from '../../src/cli/skill-command.js';
import { skillArgv, tryFastPath } from '../../src/cli/fast-path.js';

// `xbrowser skill`：只读随包发的文件，对着临时目录测，不依赖仓库里的真实说明，也不碰 daemon。

let tmp = '';

/** 一份最小的 skill 目录：主说明带 front matter，两个参考文件，一个子目录 */
function makeSkill(): string {
  tmp = mkdtempSync(join(tmpdir(), 'xbrowser-skill-'));
  const dir = join(tmp, 'skills', SKILL_DIR_NAME);
  mkdirSync(join(dir, 'references'), { recursive: true });
  mkdirSync(join(dir, 'file-upload'));
  writeFileSync(join(dir, 'SKILL.md'), `---
name: xbrowser
description: >
  A long description for skill catalogs.
---

# xbrowser

Browser automation from the command line.

## How to work

1. Do what you can already plan.
`);
  writeFileSync(join(dir, 'references', 'bridge.md'), `# The user's own Chrome

When the user says 「用我现有的浏览器」.
`);
  writeFileSync(join(dir, 'references', 'cli.md'), `# The command line in detail

> A quote is not a title.

Heredocs and the rest.
`);
  writeFileSync(join(dir, 'file-upload', 'SKILL.md'), `---
name: file-upload
description: >
  文件上传自动化决策树与实战经验。后面还有一句。
---

# File Upload

> 引用块不算。
---

## 何时用
`);
  return dir;
}

function capture(dir: string | undefined, ...args: string[]): { out: string; err: string; code: number | string | undefined } {
  const out: string[] = [];
  const err: string[] = [];
  process.exitCode = 0;
  runSkillCommand(args, { stdout: (text) => { out.push(text); }, stderr: (text) => { err.push(text); } }, dir);
  return { out: out.join(''), err: err.join(''), code: process.exitCode };
}

const SWITCHES = ['XBROWSER_FAST_PATH', 'XBROWSER_DAEMON_PORT', 'XBROWSER_SESSION'];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of SWITCHES) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  process.exitCode = 0;
});

afterEach(() => {
  process.exitCode = 0;
  for (const name of SWITCHES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  vi.restoreAllMocks();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

describe('xbrowser skill', () => {
  it('prints the guide without its front matter, and says on stderr where the rest is', () => {
    const r = capture(makeSkill());
    expect(r.code).toBe(0);
    expect(r.out.startsWith('---')).toBe(false);
    expect(r.out).toContain('# xbrowser');
    expect(r.out).toContain('## How to work');
    expect(r.out.endsWith('1. Do what you can already plan.\n')).toBe(true);
    expect(r.err).toContain(`skills/${SKILL_DIR_NAME}/SKILL.md`);
    expect(r.err).toContain('xbrowser skill --list');
  });

  it('prints one reference by name, by file name or by path', () => {
    const dir = makeSkill();
    expect(capture(dir, 'bridge').out).toContain('When the user says');
    expect(capture(dir, 'cli.md').out).toContain('Heredocs and the rest.');
    expect(capture(dir, 'references/cli.md').out).toContain('Heredocs and the rest.');
    expect(capture(dir, 'file-upload').out).toContain('> 引用块不算。');
    // 参考文件没有 front matter，原样打印
    expect(capture(dir, 'file-upload').out.startsWith('---')).toBe(true);
  });

  it('lists the guide and its references by name', () => {
    const r = capture(makeSkill(), '--list');
    expect(r.code).toBe(0);
    expect(r.out).toContain(`xbrowser v`);
    expect(r.out).toContain(`  ${SKILL_DIR_NAME.padEnd(18)} Browser automation from the command line.`);
    expect(r.out).toContain('  bridge             ');
    expect(r.out).toContain('When the user says');
    // 引用块不算标题说明，取正文第一句
    expect(r.out).toContain('  cli                Heredocs and the rest.');
    // 正文标题下只有引用块、分隔线和列表：取 front matter 的 description 的第一句
    expect(r.out).toContain('  file-upload        文件上传自动化决策树与实战经验。');
    expect(r.err).toContain('xbrowser skill <name>');
  });

  it('gives the same as a JSON envelope, errors included', () => {
    const dir = makeSkill();
    const guide = JSON.parse(capture(dir, '--json').out);
    expect(guide).toMatchObject({ success: true, command: 'skill', error: null });
    expect(guide.data.name).toBe(SKILL_DIR_NAME);
    expect(guide.data.file).toBe(`skills/${SKILL_DIR_NAME}/SKILL.md`);
    expect(guide.data.content).toContain('## How to work');
    expect(guide.data.version).toMatch(/^\d+\.\d+\.\d+/);

    const list = JSON.parse(capture(dir, '--list', '--json').out);
    expect(list.data.files.map((f: { name: string }) => f.name)).toEqual([SKILL_DIR_NAME, 'bridge', 'cli', 'file-upload']);

    const missing = capture(dir, 'nope', '--json');
    expect(missing.code).toBe(1);
    expect(missing.err).toBe('');
    const parsed = JSON.parse(missing.out);
    expect(parsed).toMatchObject({ success: false, command: 'skill' });
    expect(parsed.error).toContain('no skill file named "nope"');
  });

  it('refuses what it cannot read: a name that is not there, a path, too many names, an unknown flag', () => {
    const dir = makeSkill();
    for (const bad of ['nope', '../../../etc/passwd', 'references/../../package']) {
      const r = capture(dir, bad);
      expect(r.code, bad).toBe(1);
      expect(r.out, bad).toBe('');
      expect(r.err, bad).toContain('no skill file named');
    }
    expect(capture(dir, 'bridge', 'cli').err).toContain('skill takes one file name');
    expect(capture(dir, '--bogus').err).toContain('unknown flag --bogus');
  });

  it('says when the build ships no guide at all', () => {
    const r = capture(join(tmpdir(), 'xbrowser-no-such-skill-dir'));
    expect(r.code).toBe(1);
    expect(r.err).toContain('this build has no skills');
    expect(r.err).toContain('npm install @xbrowser/cli');
  });

  it('prints its usage for --help', () => {
    const r = capture(makeSkill(), '--help');
    expect(r.code).toBe(0);
    expect(r.out).toContain('xbrowser skill [name] [--list] [--json]');
    expect(r.out).toContain('xbrowser skill --list');
  });
});

describe('finding the guide', () => {
  it('walks up to the package whose name is @xbrowser/cli and takes skills/xbrowser under it', () => {
    const root = mkdtempSync(join(tmpdir(), 'xbrowser-root-'));
    try {
      const nested = join(root, 'dist', 'cli', 'deep');
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@xbrowser/cli' }));
      // 另一个包挡在中间：不是我们的，跳过
      mkdirSync(join(root, 'node_modules', 'other'), { recursive: true });
      writeFileSync(join(root, 'node_modules', 'other', 'package.json'), '{ not json');
      expect(resolvePackageRoot(nested)).toBe(root);
      expect(skillDirUnder(root)).toBeUndefined();
      mkdirSync(join(root, 'skills', SKILL_DIR_NAME), { recursive: true });
      writeFileSync(join(root, 'skills', SKILL_DIR_NAME, 'SKILL.md'), '# xbrowser\n');
      expect(skillDirUnder(root)).toBe(join(root, 'skills', SKILL_DIR_NAME));
      expect(listSkillFiles(skillDirUnder(root) as string)).toEqual([
        { name: SKILL_DIR_NAME, file: 'SKILL.md', lines: 1, title: '' },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds the guide that ships with this repository', () => {
    const dir = skillDirFrom(import.meta.url);
    expect(dir).toBeTruthy();
    const names = listSkillFiles(dir as string).map((f) => f.name);
    expect(names[0]).toBe(SKILL_DIR_NAME);
    expect(names).toEqual(expect.arrayContaining(['bridge', 'cloud', 'cli', 'cdp-pitfalls', 'development', 'file-upload']));
  });

  it('describes a file by the first sentence under its title, and only from the introduction', () => {
    const dir = makeSkill();
    mkdirSync(join(dir, 'content-marketing'));
    // 介绍段里只有列表：取第一条，去掉圆点、加粗和代码记号；第二节里的句子不算
    writeFileSync(join(dir, 'content-marketing', 'SKILL.md'), '# Content Marketing\n\n- **用户要求**推广 `xbrowser`\n- 另一条\n\n## 何时用\n\n不是介绍里的句子。\n');
    // 介绍段只有引用、也没有 front matter：用第一行引用
    writeFileSync(join(dir, 'references', 'cloud.md'), '# The cloud browser\n\n> Runs elsewhere.\n\n## Details\n\nNot the intro.\n');
    const byName = Object.fromEntries(listSkillFiles(dir).map((f) => [f.name, f]));
    expect(byName['content-marketing']).toMatchObject({ title: '用户要求推广 xbrowser', lines: 8 });
    expect(byName.cloud.title).toBe('Runs elsewhere.');
    expect(byName.bridge.title).toBe('When the user says 「用我现有的浏览器」.');
    expect(byName.cli.title).toBe('Heredocs and the rest.');
  });

  it('strips only a front matter that opens the file', () => {
    expect(stripFrontMatter('---\nname: x\n---\n# Title\n')).toBe('# Title\n');
    expect(stripFrontMatter('# Title\n\n---\nnot front matter\n')).toBe('# Title\n\n---\nnot front matter\n');
    expect(stripFrontMatter('---\nname: x\n')).toBe('---\nname: x\n');
  });
});

describe('the thin CLI routes skill without touching the daemon', () => {
  it('takes skill with its flags after it, or --json written before it', () => {
    expect(skillArgv(['skill'])).toEqual([]);
    expect(skillArgv(['skill', '--list'])).toEqual(['--list']);
    expect(skillArgv(['skill', 'bridge', '--json'])).toEqual(['bridge', '--json']);
    expect(skillArgv(['--json', 'skill'])).toEqual(['--json']);
    // 前面的会话旗标和说明无关：不带进去
    expect(skillArgv(['--session', 'work', 'skill', '--list'])).toEqual(['--list']);
    // `--session skill` 里的 skill 是会话名
    expect(skillArgv(['--session', 'skill'])).toBeNull();
    expect(skillArgv(['title'])).toBeNull();
    expect(skillArgv([])).toBeNull();
  });

  it('prints the guide and returns without asking any daemon', async () => {
    process.env.XBROWSER_DAEMON_PORT = '1';
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(await tryFastPath(['skill', '--list'])).toBe('fast:skill');
      const text = out.mock.calls.map((c) => String(c[0])).join('');
      expect(text).toContain(`xbrowser v`);
      expect(text).toContain(`  ${SKILL_DIR_NAME}`);
      expect(text).toContain('  bridge');
      expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('xbrowser skill <name>');
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});
