/* eslint-disable xbrowser-rules/no-raw-output -- stdout 只放说明本身；走输出层会把 xcli-core 拉进薄 CLI，还会按 8,000 字符把说明截掉（同 code.ts） */
/**
 * `xbrowser skill`：给 agent 的用法说明，和装的这一版对得上。
 *
 * 说明书在仓库的 `skills/xbrowser/SKILL.md`，随 npm 包一起发；这里只是把它和它的参考文件原样打出来。
 * 一个 agent 拿到新装的 xbrowser，第一下多半是 `xbrowser --help`——帮助里指向这里，它读到的就是这一版的写法，
 * 而不是训练数据里的旧命令。Ego Lite 的 `ego-browser skill` 是同一个做法。
 *
 * 只读随包发的文件，不碰 daemon，不起浏览器。文件名只认目录里真实有的那几个：`xbrowser skill ../../etc/passwd`
 * 找不到同名文件，直接报错。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { version as cliVersion } from '../version.js';

export const SKILL_DIR_NAME = 'xbrowser';
const PACKAGE_NAME = '@xbrowser/cli';

export const SKILL_USAGE = `xbrowser skill [name] [--list] [--json]

Print the agent guide for this version of xbrowser — the page an agent needs on
every task — or one of its references.

  xbrowser skill              the guide (SKILL.md, without its front matter)
  xbrowser skill --list       the guide and its references, by name
  xbrowser skill <name>       one reference (bridge, cloud, cli, cdp-pitfalls, file-upload, …)
  --json                      the same as an envelope`;

/** 从某个目录往上找包根（package.json 的 name 是 @xbrowser/cli）；找不到返回 undefined */
export function resolvePackageRoot(startDir: string): string | undefined {
  let dir = resolve(startDir);
  for (let i = 0; i < 6; i++) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string };
        if (parsed.name === PACKAGE_NAME) return dir;
      } catch {
        // 不是合法 JSON：不是我们要找的那份，继续往上
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/** 这份代码所在的包里有没有 skill 目录：构建出来的 chunk 在 dist/ 下，源码在 src/cli/ 下，层数不一样，所以往上找 */
export function skillDirFrom(moduleUrl: string): string | undefined {
  const root = resolvePackageRoot(dirname(fileURLToPath(moduleUrl)));
  if (!root) return undefined;
  return skillDirUnder(root);
}

export function skillDirUnder(packageRoot: string): string | undefined {
  const dir = join(packageRoot, 'skills', SKILL_DIR_NAME);
  return existsSync(join(dir, 'SKILL.md')) ? dir : undefined;
}

export interface SkillFile {
  /** `xbrowser skill <name>` 里的名字 */
  name: string;
  /** 相对 skill 目录的路径 */
  file: string;
  lines: number;
  /** 标题下面第一句像人话的说明 */
  title: string;
}

/** 去掉开头的 YAML front matter：那是给 skill 目录看的（名字、触发词），读说明的 agent 不需要 */
export function stripFrontMatter(text: string): string {
  if (!text.startsWith('---\n')) return text;
  // end 指向外层那个换行，正文从结束分隔线自己的换行之后开始
  const end = text.indexOf('\n---', 4);
  if (end < 0) return text;
  const after = text.indexOf('\n', end + 1);
  return after < 0 ? '' : text.slice(after + 1);
}

/** 第一句话，最多 100 个字符 */
function sentence(text: string): string {
  const trimmed = text.trim();
  const first = /^[^.。\n]+[.。]?/.exec(trimmed);
  return (first ? first[0] : trimmed).slice(0, 100);
}

/** front matter 里的 description（折叠多行也行）：正文标题下一句都没有时拿它当说明 */
function frontMatterSummary(text: string): string {
  if (!text.startsWith('---\n')) return '';
  const end = text.indexOf('\n---', 4);
  const lines = (end < 0 ? text.slice(4) : text.slice(4, end)).split('\n');
  const at = lines.findIndex((line) => line.startsWith('description:'));
  if (at < 0) return '';
  // 同一行上只剩折叠记号（>、|、>-）时，说明在后面缩进的几行里
  const first = lines[at].slice('description:'.length).trim().replace(/^[>|][-+]?\s*$/, '').trim();
  const folded: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() && /^\s/.test(line)) folded.push(line.trim());
    else break;
  }
  return clean(sentence([first, ...folded].filter(Boolean).join(' ')));
}

/** 去掉加粗和行内代码的记号：一行清单里只要字 */
function clean(text: string): string {
  return text.replace(/\*\*|`/g, '').replace(/\s{2,}/g, ' ').trim();
}

/**
 * 一句话说明这个文件讲什么。只看一级标题下面、第二节之前的那一段：
 * 第一句正文；只有列表就取第一条（去掉圆点）。那一段没有可读的句子时，用 front matter 的 description；
 * 再没有，用标题下第一行引用。
 */
function describe(text: string): string {
  const body = stripFrontMatter(text).split('\n');
  let inIntro = false;
  const quotes: string[] = [];
  for (const raw of body) {
    const line = raw.trim();
    if (line.startsWith('#')) {
      if (inIntro) break;
      inIntro = true;
      continue;
    }
    if (!inIntro || !line || /^(-{3,}|\*{3,}|_{3,})$/.test(line) || line.startsWith('|')) continue;
    if (line.startsWith('>')) {
      quotes.push(clean(line.replace(/^>+\s*/, '')));
      continue;
    }
    if (line.startsWith('- ') || line.startsWith('* ')) return clean(sentence(line.slice(2)));
    return clean(sentence(line));
  }
  return frontMatterSummary(text) || (quotes.length ? clean(sentence(quotes[0])) : '');
}

function countLines(text: string): number {
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

/** skill 目录里能按名字取的文件：主说明、references/*.md、子目录里的 SKILL.md */
export function listSkillFiles(dir: string): SkillFile[] {
  const read = (file: string): string => readFileSync(join(dir, file), 'utf8');
  const entry = (name: string, file: string): SkillFile => {
    const text = read(file);
    return { name, file, lines: countLines(text), title: describe(text) };
  };
  const files: SkillFile[] = [entry(SKILL_DIR_NAME, 'SKILL.md')];
  const references = join(dir, 'references');
  if (existsSync(references)) {
    for (const item of readdirSync(references).sort()) {
      if (item.endsWith('.md')) files.push(entry(item.slice(0, -3), join('references', item)));
    }
  }
  for (const item of readdirSync(dir).sort()) {
    if (item === 'references') continue;
    const file = join(item, 'SKILL.md');
    if (existsSync(join(dir, file))) files.push(entry(item, file));
  }
  return files;
}

export interface SkillIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

function findFile(files: SkillFile[], wanted: string): SkillFile | undefined {
  return files.find((f) => f.name === wanted || `${f.name}.md` === wanted)
    ?? files.find((f) => f.file === wanted || f.file === `${wanted}/SKILL.md`);
}

/**
 * 跑 `xbrowser skill …`。出错时退出码留 1：`--json` 下错误也进信封（stdout），否则写到 stderr。
 * `dir` 和 `io` 可以注入，测试用临时目录跑，不依赖仓库里的真实文件。
 */
export function runSkillCommand(
  args: string[],
  io: SkillIo = { stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text) },
  dir: string | undefined = skillDirFrom(import.meta.url),
): void {
  let list = false;
  let json = false;
  let name: string | undefined;
  const usage = (): void => io.stdout(`${SKILL_USAGE}\n`);
  const fail = (message: string): void => {
    process.exitCode = 1;
    if (json) io.stdout(`${JSON.stringify({ success: false, command: 'skill', data: null, error: message, meta: { duration: 0 } }, null, 2)}\n`);
    else io.stderr(`Error: ${message}\n`);
  };

  for (const arg of args) {
    if (arg === '--list' || arg === '-l') list = true;
    else if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') { usage(); return; }
    else if (arg.startsWith('-')) { fail(`unknown flag ${arg}. ${SKILL_USAGE.split('\n')[0]}`); return; }
    else if (name === undefined) name = arg;
    else { fail(`skill takes one file name, got "${name}" and "${arg}". xbrowser skill --list`); return; }
  }

  if (!dir || !existsSync(dir)) {
    fail(`this build has no skills/${SKILL_DIR_NAME} directory next to its package.json. The npm package ships it: npm install @xbrowser/cli`);
    return;
  }
  const files = listSkillFiles(dir);
  if (list) {
    if (json) {
      io.stdout(`${JSON.stringify({ success: true, command: 'skill', data: { version: cliVersion, files }, error: null, meta: { duration: 0 } }, null, 2)}\n`);
      return;
    }
    io.stdout(`xbrowser v${cliVersion} · skills/${SKILL_DIR_NAME}\n`);
    for (const f of files) io.stdout(`  ${f.name.padEnd(18)} ${f.title}  (${f.lines} lines)\n`);
    io.stderr(`Read one: xbrowser skill <name>\n`);
    return;
  }

  const wanted = name ?? SKILL_DIR_NAME;
  const hit = findFile(files, wanted);
  if (!hit) {
    fail(`no skill file named "${wanted}". xbrowser skill --list`);
    return;
  }
  const text = readFileSync(join(dir, hit.file), 'utf8');
  const content = hit.name === SKILL_DIR_NAME ? stripFrontMatter(text).replace(/^\s+/, '') : text;
  if (json) {
    io.stdout(`${JSON.stringify({ success: true, command: 'skill', data: { version: cliVersion, name: hit.name, file: `skills/${SKILL_DIR_NAME}/${hit.file}`, lines: hit.lines, content }, error: null, meta: { duration: 0 } }, null, 2)}\n`);
    return;
  }
  io.stdout(content.endsWith('\n') ? content : `${content}\n`);
  io.stderr(`xbrowser v${cliVersion} · skills/${SKILL_DIR_NAME}/${hit.file} · ${hit.lines} lines · the rest: xbrowser skill --list\n`);
}
