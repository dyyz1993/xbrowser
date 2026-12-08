import { z } from 'zod';
import { ok, normalizeTips } from '@dyyz1993/xcli-core';
import type { BrowserCommandContext } from '../context.js';
import { registerCommand } from './command-registry.js';
import { createRuleEngine } from '../cdp-interceptor/rules-engine.js';
import { loneClickUnderGuard } from '../cdp-interceptor/trusted-click.js';

export const evaluateCommand = registerCommand({
  name: 'eval',
  description: 'Evaluate JavaScript expression in the browser (--frame <url-substring> 可定向到 iframe 上下文，跨域 iframe 亦可；--file <路径|-> 从文件或 stdin 读脚本，CLI 侧处理，不过 shell)',
  scope: 'page',
  parameters: z.object({
    expression: z.string().optional(),
    frame: z.string().optional().describe('在 URL 含此子串的 iframe 里执行（同进程用 contextId，跨域 OOPIF 用 Target auto-attach）'),
    // Internal: base64url-encoded script set by the router for `eval <js...>`,
    // so multiline/semicolon JS survives chain parsing (which splits on ';'
    // and whitespace). Not intended for direct CLI use.
    'script-b64': z.string().optional().describe('Internal: base64url script set by the CLI router; do not pass directly'),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    const rawScript = p['script-b64'];
    const expression = rawScript
      ? Buffer.from(rawScript, 'base64url').toString('utf8')
      : p.expression;
    if (!expression || !expression.trim()) {
      return { ok: false, error: 'eval: expression is required' };
    }
    const engine = createRuleEngine();
    engine.start();
    const decision = engine.evaluate({
      method: 'Runtime.evaluate',
      params: { expression },
      sessionId: 'eval-check',
      direction: 'client→browser' as const,
    });
    engine.stop();

    const frame = p.frame ?? ctx.frame;
    const run = (): Promise<unknown> =>
      frame ? ctx.page.evaluateInFrame(frame, expression) : ctx.page.evaluate(expression);

    let result: unknown;
    try {
      result = await run();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // 顶层 const/let 落在全局词法作用域里跨调用存活（一个月归档里 "already
      // declared" 40 次，失败后模型多半原样重试再失败）——包一层块作用域重试
      // 一次：块内声明随块结束消失，块的完成值仍是最后一个表达式，返回值
      // 语义不变。只重试一次，再失败就原样报错。
      if (/has already been declared|redeclaration/i.test(message)) {
        const wrapped = `{ ${expression} }`;
        try {
          result = frame ? await ctx.page.evaluateInFrame(frame, wrapped) : await ctx.page.evaluate(wrapped);
        } catch {
          throw err;
        }
      } else if (isParseFailure(message)) {
        throw new Error(`${message}\n${syntaxGuidance()}`);
      } else {
        throw err;
      }
    }
    const response = ok({ result });
    // A lone click the driver runs as a trusted click is not a blocked command: the executor
    // reports the conversion itself (or the driver throws the refusal), so no "替代" tip here.
    if (decision && decision.severity === 'danger' && !loneClickUnderGuard(decision, expression)) {
      // Only show fix suggestion as tip (the full warning is verbose for batch execution)
      response.tips = normalizeTips([`${decision.suggestion}`]);
    }
    return response;
  },
});

/**
 * A parse failure of the eval'd SCRIPT — not a SyntaxError raised by page
 * code the script called (JSON.parse keeps its own message, recognizable by
 * its "in JSON" wording).
 */
function isParseFailure(message: string): boolean {
  if (/in JSON/i.test(message)) return false;
  return /syntax ?error|unexpected end of input|unexpected token|invalid or unexpected token|missing \)/i.test(message);
}

/** The two ways to run a script that never passes through shell quoting. */
function syntaxGuidance(): string {
  return [
    '脚本没跑起来（解析失败，行号是页内的）。多半是这两种情况之一：',
    '① 引号/反斜杠被 shell 改坏了 —— 让脚本别过 shell：',
    '     xbrowser eval --file <脚本文件>      （--file - 从 stdin 读）',
    '     或用单引号/heredoc 把整段脚本贴进命令（引号内换行原样保留）',
    '② 括号没配对 —— 数一遍 ( [ { 和 ) ] }。',
  ].join('\n');
}
