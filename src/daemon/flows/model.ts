import { z } from 'zod/v4';

export const keySchema = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).refine(v => v !== 'review');
const name = z.string().trim().min(1).max(48).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const counter = z.number().int().nonnegative();
export const actionLimit = 12;

// A small vocabulary for reversible view changes. Both capture and playback enforce it.
// No user-entered text, selectors, URLs, keyboard events or page-supplied program source.
export const safeLabels = [
  '展开', '收起', '展开筛选', '打开筛选', '筛选', '切换视图', '更多筛选', '高级筛选', '清除筛选',
  '按日期筛选', '按月查看', '按周查看', '今天', '昨天', '本周', '近 7 天', '近 30 天', '本月', '上月',
  '筛选条件', '重置筛选', '全部订单', '全部日期', '本季度', '上季度', '今年', '去年', '最近 7 天', '最近 30 天',
  '全部', '查看详情', '显示详情', '隐藏详情', '下一页', '上一页', '列表视图', '网格视图',
  '关闭', '关闭提示', '关闭弹窗', '知道了', '我知道了', '稍后提醒', '不再显示提示', '已核对', '确认范围',
  'show', 'hide', 'expand', 'collapse', 'filters', 'filter', 'show filters', 'open filters',
  'reset filters', 'clear filters', 'all orders', 'date range', 'this quarter', 'this year', 'last year',
  'all', 'today', 'yesterday', 'this week', 'this month', 'last month', 'last 7 days', 'last 30 days',
  'show details', 'hide details', 'next page', 'previous page', 'close', 'close dialog', 'dismiss', 'got it',
] as const;
export const safeLabel = z.enum(safeLabels);
// Arbitrary tab and summary text is never used as a label or persisted.
const displayLabel = z.union([safeLabel, z.enum(['切换页签', '展开分组', '收起分组'])]);
const action = z.strictObject({ label: displayLabel, target: digest, before: digest, after: digest });
export type FlowAction = z.infer<typeof action>;
export const saveForm = z.object({ key: keySchema, title: name, auto: z.boolean(), replace: z.string().optional() });
const flow = z.strictObject({
  key: keySchema, title: name, revision: z.uuid(), auto: z.boolean(), updated: counter,
  site: z.string().max(300), route: digest, actions: z.array(action).min(1).max(actionLimit),
  binding: z.strictObject({ digest, verified: z.boolean() }).optional(),
  pendingClick: z.number().int().min(1).max(actionLimit).optional(),
  successes: counter, failures: counter, issue: z.string().max(120).optional(),
}).refine(f => f.actions.every((a, i) => a.before !== a.after && (!i || f.actions[i - 1].after === a.before)));
export type Flow = z.infer<typeof flow>;

export const enqueueForm = z.object({
  title: name, steps: z.array(z.union([keySchema, z.literal('review')])).min(1).max(12),
  revisions: z.array(z.uuid().nullable()).max(12).optional(),
});
const job = z.strictObject({
  id: z.uuid(), title: name, created: counter, updated: counter,
  steps: z.array(z.strictObject({ key: z.union([keySchema, z.literal('review')]), revision: z.uuid().optional() })).min(1).max(12),
  state: z.enum(['queued', 'running', 'waiting', 'blocked', 'completed', 'cancelled']),
  index: counter, // next step to do; only advance after a verified outcome
  verified: counter, // verified actions within that step
  uncertain: z.boolean(), // persist BEFORE an action that might be delivered
  reason: z.string().max(160).optional(),
}).refine(t => t.index <= t.steps.length && (t.state === 'completed') === (t.index === t.steps.length));
export type WorkItem = z.infer<typeof job>;
export const accountFile = z.strictObject({
  version: z.literal(1), session: z.string(), createdAt: z.string(),
  flows: z.array(flow).max(64), jobs: z.array(job).max(60),
}).refine(m => new Set(m.flows.map(f => f.key)).size === m.flows.length &&
  new Set(m.jobs.map(t => t.id)).size === m.jobs.length);
export type AccountWork = z.infer<typeof accountFile>;
export interface WorkView {
  flows: Array<Omit<Flow, 'actions' | 'route' | 'binding'> & { steps: string[]; guarded?: boolean; validated?: boolean }>;
  monitor?: import('./runs.js').RunView;
  jobs: WorkItem[];
  error?: string;
}
export interface DraftView {
  version: string;
  labels: string[];
  pending?: boolean;
  issue?: string;
  saved?: string;
}
export interface AssistResult {
  success: boolean;
  mode: 'automatic' | 'human' | 'timeout' | 'stopped';
  verified: number;
  flow?: string;
  reason?: string;
}
