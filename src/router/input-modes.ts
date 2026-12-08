import { executeChain, type ExecutionResult } from '../executor.js';
import { forwardExec } from '../client/daemon-client.js';
import type { ChainOptions } from '../executor/types.js';
import { getCommandNames } from '../commands/command-registry.js';
import { printChainResult, printChainResultJsonLines } from '../cli/chain-output.js';
import { outputEnvelope } from '../cli/output.js';
import { showMainHelp } from '../cli/help.js';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { capOutput, formatCapNotice, resolveOutputCap } from '../cli/output-cap.js';
import { formatUnknownOptionsError } from '../cli/unknown-options.js';
import { recordUsage, type UsageChannel } from '../usage/usage.js';
import { tip } from '@dyyz1993/xcli-core';

/**
 * The output mode the global flags on the command line ask for. Shared by the
 * entry points whose commands are not in argv (a quoted chain, stdin), so that
 * `--json` means the same whichever way the commands came in.
 */
function outputModeFromArgv(argv?: string[]): 'json' | 'yaml' | 'text' {
  const hasJson = argv
    ? argv.some((a) => a === '--json' || a.startsWith('--json=') || a.includes(' --json') || a.startsWith('--json')) || argv.includes('-j')
    : false;
  const hasYaml = argv ? argv.some((a) => a === '--yaml' || a.startsWith('--yaml=')) : false;
  return hasJson ? 'json' : hasYaml ? 'yaml' : 'text';
}

export function parseEvalFlags(argv: string[]): string[] {
  const commands: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-e' || argv[i] === '--eval') {
      const cmd = argv[i + 1];
      if (!cmd) {
        console.error('Error: -e/--eval requires a command argument');
        throw new Error('Command failed');
      }
      commands.push(cmd);
      i++;
    }
  }
  return commands;
}

export function extractCdpFromArgv(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--cdp' && argv[i + 1]) return argv[i + 1];
    if (typeof argv[i] === 'string' && argv[i].startsWith('--cdp=')) return argv[i].slice(6);
  }
  return process.env.XBROWSER_CDP;
}

export function extractSessionNameFromArgv(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--session' && argv[i + 1]) return argv[i + 1];
    if (typeof argv[i] === 'string' && argv[i].startsWith('--session=')) return argv[i].slice(10);
  }
  return process.env.XBROWSER_SESSION || 'default';
}

/** 全局 --frame <url-substring>：OOPIF 路由默认值（链内每个子命令继承） */
export function extractFrameFromArgv(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--frame' && argv[i + 1]) return argv[i + 1];
    if (typeof argv[i] === 'string' && argv[i].startsWith('--frame=')) return argv[i].slice(7);
  }
  return undefined;
}

export async function handleStdinMode(stdinCommands: string[], argv?: string[]): Promise<void> {
  // Each stdin line is independent; use sequence mode instead of short-circuiting.
  const chain = stdinCommands.join(' ; ');
  const chainResult = await executeChain(chain, {
    fileMode: true,
    cdpEndpoint: argv ? extractCdpFromArgv(argv) : undefined,
    sessionName: argv ? extractSessionNameFromArgv(argv) : 'default',
    frame: argv ? extractFrameFromArgv(argv) : undefined,
    ...chainRoutingFromArgv(argv),
  });
  // `--json` used to be ignored here, then `--yaml` was: the run came out as
  // text however it was asked for
  const outputMode = outputModeFromArgv(argv);
  if (outputMode !== 'text') {
    printChainResultJsonLines(chainResult, outputMode);
  } else {
    printChainResult(chainResult);
  }
  if (!chainResult.success) throw new Error('Command failed');
}

export async function handleEvalMode(argv: string[]): Promise<void> {
  const evalCommands = parseEvalFlags(argv);
  if (evalCommands.length === 0) return;
  // `-e --help` asks for the CLI help; it is not a script literally named
  // "--help" (it was base64-wrapped and evaluated on the page). Exact values
  // only: a script that merely contains the word "help" still runs as a script.
  if (evalCommands.includes('--help') || evalCommands.includes('-h')) {
    showMainHelp();
    return;
  }
  const knownCommands = new Set(getCommandNames());
  const chainParts = evalCommands.map((value) => {
    const firstWord = value.trim().split(/\s+/)[0] || '';
    if (knownCommands.has(firstWord)) return value;
    const scriptB64 = Buffer.from(value, 'utf8').toString('base64url');
    return `eval --script-b64 ${scriptB64}`;
  });
  const chainResult = await executeChain(chainParts.join(' ; '), {
    cdpEndpoint: extractCdpFromArgv(argv),
    sessionName: extractSessionNameFromArgv(argv),
    ...chainRoutingFromArgv(argv),
  });
  printChainResult(chainResult);
  if (!chainResult.success) throw new Error('Command failed');
}

export function findEvalStart(argv: string[]): number {
  const flagsWithValue = new Set(['--session', '--cdp', '--frame']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-e' || a === '--eval') return -1;
    if (a.startsWith('--')) {
      if (flagsWithValue.has(a)) {
        i++;
        continue;
      }
      continue;
    }
    return a === 'eval' ? i : -1;
  }
  return -1;
}

/** --headed / XBROWSER_HEADED=1：隐藏的有头浏览器会话（无值布尔 flag） */
export function extractHeadedFromArgv(argv?: string[]): boolean {
  return (!!argv && argv.includes('--headed')) || process.env.XBROWSER_HEADED === '1';
}

/** --cloud / XBROWSER_CLOUD=1：远程云浏览器会话（无值布尔 flag，优先于 --headed） */
export function extractCloudFromArgv(argv?: string[]): boolean {
  return (!!argv && argv.includes('--cloud')) || process.env.XBROWSER_CLOUD === '1';
}

/** --bridge / XBROWSER_BRIDGE=1：用户浏览器里的桥会话（无值布尔 flag） */
export function extractBridgeFromArgv(argv?: string[]): boolean {
  return (!!argv && argv.includes('--bridge')) || process.env.XBROWSER_BRIDGE === '1';
}

/**
 * 从 argv 取出链级路由旗标：--cloud 优先于 --headed，--bridge 独立。只在设置时才带对应的键，
 * 没带这些旗标时 executeChain 收到的选项和以前一模一样。
 *
 * 以前这里没有 --bridge：eval、引号命令链、Heredoc、-e 都把它丢了，链的首步落进本地浏览器
 * 并报成功——用户明明写的是「在我的 Chrome 里」（2026-12-08 真桥实测：Chrome 没有窗口时
 * `eval --bridge` 照样「成功」，桥日志里却没有它）。
 */
export function chainRoutingFromArgv(argv?: string[]): Pick<ChainOptions, 'cloud' | 'headed' | 'bridge'> {
  const cloud = extractCloudFromArgv(argv);
  const headed = extractHeadedFromArgv(argv);
  const bridge = extractBridgeFromArgv(argv);
  return {
    ...(cloud ? { cloud: true } : headed ? { headed: true } : {}),
    ...(bridge ? { bridge: true } : {}),
  };
}

export async function handleEvalScript(parts: string[], argv: string[]): Promise<void> {
  const cdpEndpoint = extractCdpFromArgv(argv);
  const sessionName = extractSessionNameFromArgv(argv);
  const headed = extractHeadedFromArgv(argv);
  // --cloud 优先于 --headed：两个都给时只有 cloud 生效
  const cloud = extractCloudFromArgv(argv);
  const bridge = extractBridgeFromArgv(argv);
  // 输出模式 flag 不能混进表达式（曾把 --json 拼进脚本尾部造成语法错）
  const mode = argv.some((a) => a === '--json' || a.startsWith('--json=') || a === '-j') ? 'json'
    : argv.some((a) => a === '--yaml' || a.startsWith('--yaml=')) ? 'yaml' : 'text';
  // eval script 形态必须优先转发 daemon——本地 executeChain 会新起独立
  // Chrome（不与 goto/frames 的 daemon session 共享），--frame 的
  // getFrameTree 在空浏览器上三路未命中（mail.qq.com 实战冒烟实证）
  // tips 一并带出（例如受信任点击改造的笔记：守卫把一次 el.click() 改成了真实鼠标点击）
  const evalFull = argv.includes('--full');
  const emit = (result: Pick<ExecutionResult, 'success' | 'data' | 'message' | 'tips'>, duration: number): void => {
    // #571: eval 是大输出的头号来源（占全部返回字符的 81%）——超阈值就截断落盘。
    // 文本模式的步骤 raw 带 `--full`：printChainResult 的按步截断据此跳过，不二次截
    // （--full 时 emit 不截，raw 里没有旗标的话打印层会把它截回去）。
    const capped = capOutput('eval', result.data, { mode, full: evalFull });
    const tips = capped.truncated
      ? [...(result.tips ?? []), tip.info(formatCapNotice('eval', capped, resolveOutputCap().maxChars))]
      : result.tips;
    const stepRaw = evalFull ? 'eval --full' : 'eval';
    if (mode === 'json' || mode === 'yaml') {
      // message 必须以 message 键传入——outputEnvelope/formatEnvelope 从 message 映射到
      // 信封 error 字段（曾误塞 error 键，[CDP-Guard] 拦截提示被吃成 error:null）
      outputEnvelope({ success: result.success, data: capped.data, message: result.message, tips, duration }, { command: 'eval' }, mode);
    } else {
      printChainResult({ success: result.success, steps: [{ command: 'eval', raw: stepRaw, success: result.success, data: capped.data, message: result.message, tips, duration }], totalDuration: duration });
    }
  };

  // #579：在 `--file` 与脚本拼接之前拒绝不认识的 `--参数`（如 `eval --bogus 1 1+1`），
  // 不让未知旗标混进脚本导致位置参数错位或在页面上跑出 ReferenceError；`--` 之后全部按原样当脚本。
  const EVAL_VALUE_FLAGS = new Set(['--frame', '--session', '--cdp', '--expression', '--file', '--script-b64']);
  const EVAL_VALUELESS_FLAGS = new Set(['--json', '--yaml', '-j', '--bridge', '--headed', '--cloud', '--full', '--help', '-h']);
  const unknownEvalFlags: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '--') break;
    const eq = part.startsWith('--') ? part.indexOf('=') : -1;
    const name = eq === -1 ? part : part.slice(0, eq);
    if (EVAL_VALUE_FLAGS.has(name)) {
      if (eq === -1) i++;
      continue;
    }
    if (EVAL_VALUELESS_FLAGS.has(name)) continue;
    // 长旗标至少 2 个字母（`--bogus`、`--full-page`）；单字母 `--a` 保留给 JS 自减表达式
    if (/^--[a-zA-Z][a-zA-Z0-9-]+$/.test(name)) {
      unknownEvalFlags.push(name.slice(2));
    }
  }
  if (unknownEvalFlags.length > 0) {
    const usageChannel: UsageChannel = bridge ? 'bridge' : cloud ? 'cloud' : cdpEndpoint ? 'cdp' : 'local';
    recordUsage({ kind: 'bad-params', command: 'eval', paramKeys: unknownEvalFlags, errorClass: 'bad-params', channel: usageChannel });
    const message = formatUnknownOptionsError('eval', unknownEvalFlags, ['--expression', '--file', '--frame']);
    if (mode === 'json' || mode === 'yaml') {
      outputEnvelope({ success: false, data: null, message }, { command: 'eval' }, mode);
    } else {
      console.error(`Error: ${message}`);
    }
    throw new Error('Command failed');
  }

  // `--file <路径>` / `--file=-`：脚本从文件或 stdin 读，客户端侧处理——多行、带引号、
  // 带正则的脚本不再过 shell 引号（归档里 `eval "<js>"` 写法失败率 12.6%，约八成
  // 是引号/反斜杠层次把脚本改坏了）。读完编码成 script-b64，走与内联脚本同一条路。
  const fileIdx = parts.findIndex((part) => part === '--file' || part.startsWith('--file='));
  if (fileIdx >= 0) {
    const inline = parts[fileIdx].startsWith('--file=') ? parts[fileIdx].slice('--file='.length) : parts[fileIdx + 1];
    if (!inline) {
      console.error('Error: eval --file requires a path (or - for stdin)');
      throw new Error('Command failed');
    }
    let script: string;
    try {
      if (inline === '-') {
        if (process.stdin.isTTY) {
          console.error('Error: eval --file - 需要从 stdin 读脚本（管道传入），当前是终端');
          throw new Error('eval --file stdin is a TTY');
        }
        script = readFileSync(0, 'utf8');
      } else {
        script = readFileSync(resolve(inline), 'utf8');
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('--file')) throw err;
      console.error(`Error: eval --file 读不到 ${inline === '-' ? 'stdin' : inline}: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error('Command failed');
    }
    if (!script.trim()) {
      console.error('Error: eval --file 的脚本是空的');
      throw new Error('Command failed');
    }
    const fileB64 = Buffer.from(script, 'utf8').toString('base64url');
    // 文件就是整份脚本：其它位置参数一并丢弃（混进来的 token 只会让脚本变怪）
    parts = ['--script-b64', fileB64];
  }

  if (parts[0] === '--script-b64' && parts[1]) {
    const chainResult = await executeChain(`eval --script-b64 ${parts[1]}`, { cdpEndpoint, sessionName, frame: extractFrameFromArgv(argv), ...chainRoutingFromArgv(argv) });
    emit({ success: chainResult.success, data: chainResult.steps[chainResult.steps.length - 1]?.data ?? null, message: chainResult.steps[chainResult.steps.length - 1]?.message, tips: chainResult.steps[chainResult.steps.length - 1]?.tips }, chainResult.totalDuration);
    if (!chainResult.success) throw new Error('Command failed');
    return;
  }

  let frame: string | undefined;
  // eval 之后的 token 分两类：已知的旗标，和脚本的行。脚本自己可以以 `--` 开头
  // （JS 自减），所以不能「见到 -- 开头就跳过」；只能按这张表跳过已知的旗标——
  // 表漏一个，`--flag\n<脚本>` 就会被发到页面上（#559 的 `--expression`、更早的
  // `--bridge` 都是这样坏的）。新增全局旗标时同步这里。
  const VALUE_FLAGS = new Set(['--frame', '--session', '--cdp', '--expression']);
  // --full（#571 的输出截断开关）是无值布尔 flag：不跳过就会被当成脚本的第 2 行
  const VALUELESS_FLAGS = new Set(['--json', '--yaml', '-j', '--bridge', '--headed', '--cloud', '--full']);
  const scriptLines: string[] = [];
  const expressionLines: string[] = [];
  let afterDashDash = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!afterDashDash && part === '--') {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash) {
      const eq = part.startsWith('--') ? part.indexOf('=') : -1;
      const name = eq === -1 ? part : part.slice(0, eq);
      if (VALUE_FLAGS.has(name)) {
        // `--flag value` 与 `--flag=value` 两种写法都认
        const value = eq === -1 ? parts[i + 1] : part.slice(eq + 1);
        if (eq === -1) i++;
        if (name === '--frame') frame = value;
        else if (name === '--expression') expressionLines.push(value ?? '');
        continue;
      }
      if (VALUELESS_FLAGS.has(name)) continue;
    }
    scriptLines.push(part);
  }
  // `--expression <js>`（eval --help 列出的写法）与位置参数二选一；两个都有时只认旗标
  const script = (expressionLines.length ? expressionLines : scriptLines).join('\n');
  if (!script.trim()) {
    console.error('Error: eval requires a script (usage: xbrowser eval <js...>)');
    throw new Error('Command failed');
  }
  const b64 = Buffer.from(script, 'utf8').toString('base64url');
  const scriptParams = { ...(frame ? { frame } : {}), 'script-b64': b64 };
  // 优先转发 daemon（与 goto/frames 共享同一浏览器 session）；daemon 不可达再本地
  // --cloud 是第 8 个参数且优先于 --headed（第 7 个）：只在带各自旗标时多传，
  // 都不带时保持 4 个参数的形状。
  // --bridge 是第 6 个参数：带了就必须传——以前这里没有它，没有粘性会话时 eval 会落进
  // 本地浏览器并报成功
  const forwarded = cloud
    ? await forwardExec('eval', scriptParams, sessionName, cdpEndpoint, undefined, bridge || undefined, undefined, true).catch(() => null)
    : headed
      ? await forwardExec('eval', scriptParams, sessionName, cdpEndpoint, undefined, bridge || undefined, true).catch(() => null)
      : bridge
        ? await forwardExec('eval', scriptParams, sessionName, cdpEndpoint, undefined, true).catch(() => null)
        : await forwardExec('eval', scriptParams, sessionName, cdpEndpoint).catch(() => null);
  if (forwarded) {
    emit({ success: forwarded.success, data: forwarded.data, message: forwarded.message, tips: forwarded.tips }, 0);
    if (!forwarded.success) throw new Error('Command failed');
    return;
  }
  const chain = frame
    ? `eval --frame ${frame} --script-b64 ${b64}`
    : `eval --script-b64 ${b64}`;
  const chainResult = await executeChain(chain, { cdpEndpoint, sessionName, ...chainRoutingFromArgv(argv) });
  emit({ success: chainResult.success, data: chainResult.steps[chainResult.steps.length - 1]?.data ?? null, message: chainResult.steps[chainResult.steps.length - 1]?.message, tips: chainResult.steps[chainResult.steps.length - 1]?.tips }, chainResult.totalDuration);
  if (!chainResult.success) throw new Error('Command failed');
}

export async function handleChainInput(input: string, argv?: string[]): Promise<void> {
  const mode = outputModeFromArgv(argv);
  const chainResult = await executeChain(input, {
    cdpEndpoint: extractCdpFromArgv(argv ?? []),
    sessionName: extractSessionNameFromArgv(argv ?? []),
    frame: argv ? extractFrameFromArgv(argv) : undefined,
    ...chainRoutingFromArgv(argv),
  });
  if (mode === 'json' || mode === 'yaml') {
    outputEnvelope(
      {
        success: chainResult.success,
        data: {
          steps: chainResult.steps.map((s) => {
            // #571: 每步的返回单独截断（命令名取 raw 的第一个词，插件命令 "site cmd" 也适用）
            const cmdName = s.command.split(/\s+/)[0] ?? s.command;
            const capped = capOutput(cmdName, s.data, { mode, full: s.raw.includes('--full') });
            return {
              command: s.raw,
              success: s.success,
              data: capped.data,
              duration: s.duration,
              ...(capped.truncated ? { tips: [tip.info(formatCapNotice(cmdName, capped, resolveOutputCap().maxChars))] } : {}),
              ...(s.hookOutputs?.length ? { hooks: s.hookOutputs } : {}),
            };
          }),
        },
        duration: chainResult.totalDuration,
      },
      { command: 'chain', totalSteps: chainResult.steps.length },
      mode,
    );
  } else {
    printChainResult(chainResult);
  }
  if (!chainResult.success) throw new Error('Command failed');
}
