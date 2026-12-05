/**
 * smartClick / smartType —— 按页面指纹走策略阶梯的交互命令。
 *
 * 与 click / fill 的区别：先探测页面框架（Page Profiler），再按策略阶梯执行——
 * P0 真实事件 → P1 定位/懒加载辅助 → P2 按框架直调，每次降级记录原因，
 * 失败时返回「试过什么、被什么挡住」的结构化诊断。
 *
 * 三通道同源：handler 只调用 src/interaction/ladder.ts 的纯逻辑，
 * 主通道（cdp-driver）、面板通道（daemon /rpc）、桥接通道（server.mjs）跑同一份代码。
 */
import { z } from 'zod';
import { ok, normalizeTips, tip, type Tip } from '@dyyz1993/xcli-core';
import type { BrowserCommandContext } from '../context.js';
import { registerCommand } from './command-registry.js';
import { smartClick, smartType, profilePage, describeProfile, type SmartResult } from '../interaction/ladder.js';

const stepSchema = z.object({
  strategy: z.string(),
  action: z.string(),
  ok: z.boolean(),
  reason: z.string().optional(),
});

const resultSchema = z.object({
  ok: z.boolean(),
  strategy: z.string().nullable(),
  profile: z.string(),
  profileMs: z.number(),
  tried: z.array(stepSchema),
  point: z.object({ x: z.number(), y: z.number() }).optional(),
  value: z.string().optional(),
  controlledRevert: z.boolean().optional(),
  detail: z.string().optional(),
});

const target = {
  selector: z.string().optional().describe('CSS 选择器（P2 框架直调需要它）'),
  text: z.string().optional().describe('按可见文本找元素（button / a / [role=button] 等）'),
  lazyContainer: z.string().optional().describe('目标不存在时先点这个容器触发懒加载（QQ 邮箱搜索框形态）'),
  frame: z.string().optional().describe('跨域 iframe（OOPIF）的 URL 子串；同源 iframe 不需要（定位脚本自己会穿进去）'),
};

function tips(r: SmartResult): Array<string | Tip> {
  const out: Array<string | Tip> = [`页面指纹: ${r.profile}（探测 ${r.profileMs}ms）`];
  if (r.ok) {
    out.push(`策略: ${r.strategy}`);
  } else {
    out.push('全部策略未生效，逐级诊断见 tried');
  }
  if (r.controlledRevert) out.push('检测到受控组件回弹，已降级到原生 setter + onChange');
  // warn 而不是 info：命令成功了，但页面上零事件流。warn 级 tip 会进 --json 信封的 meta.warnings，
  // 只读信封的 agent 也能看见
  if (r.detail) {
    out.push(tip.warn(`框架直调（P2）：${r.detail}。绕过事件系统直接调用框架处理器，页面无任何事件流，站点的行为埋点可发现（守卫规则 framework-direct 以 warn 记录）`));
  }
  return out;
}

registerCommand({
  name: 'smart-click',
  description: 'Click an element with the strategy ladder (profile the page framework, then real mouse → lazy-load → framework call)',
  scope: 'element',
  selectorParams: ['selector'],
  parameters: z.object({ ...target }),
  result: resultSchema,
  examples: [
    { cmd: `xbrowser smart-click --selector '#submit'`, description: '按选择器点击' },
    { cmd: `xbrowser smart-click --text 'Connect a domain'`, description: '按可见文本点击' },
    { cmd: `xbrowser smart-click --selector '.wrap input' --lazy-container '.wrap'`, description: '目标不存在时先点容器触发懒加载' },
    { cmd: `xbrowser smart-click --selector '#agree' --frame captcha.example.com`, description: '点跨域 iframe（OOPIF）里的元素' },
  ],
  handler: async (p, ctx: BrowserCommandContext) => {
    const r = await smartClick(ctx.page, { selector: p.selector, text: p.text, lazyContainer: p.lazyContainer, frame: p.frame });
    return ok({ ...r }, normalizeTips(tips(r)));
  },
});

registerCommand({
  name: 'smart-type',
  description: 'Type text into an input with the strategy ladder (real key stream → controlled-revert detection → native setter + onChange)',
  scope: 'element',
  selectorParams: ['selector'],
  result: resultSchema,
  parameters: z.object({
    selector: z.string(),
    text: z.string().describe('要输入的文字'),
    lazyContainer: z.string().optional().describe('输入框不存在时先点这个容器触发懒加载'),
    pressEnterAfter: z.boolean().optional().default(false).describe('输入后按 Enter（真实按键被挡时调 onKeyDown）'),
    frame: z.string().optional().describe('跨域 iframe（OOPIF）的 URL 子串；同源 iframe 不需要'),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    const r = await smartType(ctx.page, {
      selector: p.selector,
      text: p.text,
      lazyContainer: p.lazyContainer,
      pressEnterAfter: p.pressEnterAfter,
      frame: p.frame,
    });
    return ok({ ...r }, normalizeTips(tips(r)));
  },
});

registerCommand({
  name: 'profile',
  description: 'Detect the page framework fingerprint (React version, Vue, Next/Nuxt, Angular, Svelte, Solid, jQuery, Shadow DOM) in <30ms',
  scope: 'page',
  result: z.object({
    profile: z.string(),
    react: z.string().nullable(),
    vue: z.number().nullable(),
    meta: z.object({ next: z.boolean(), nuxt: z.boolean() }),
    angular: z.string().nullable(),
    svelte: z.boolean(),
    solid: z.boolean(),
    jquery: z.boolean(),
    shadowDom: z.boolean(),
    ms: z.number(),
  }),
  examples: [
    { cmd: `xbrowser profile`, description: '探测当前页面的框架指纹' },
  ],
  handler: async (_p, ctx: BrowserCommandContext) => {
    const p = await profilePage(ctx.page);
    return ok({ profile: describeProfile(p), ...p }, normalizeTips([`页面指纹: ${describeProfile(p)}（探测 ${p.ms}ms）`]));
  },
});
