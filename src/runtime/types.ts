/**
 * 交互元素快照目标。
 *
 * 字段精简原则：只保留对 AI 决策和实际操作有意义的字段。
 * 已移除的零副作用字段（实测无消费方，详见 docs/snapshot-benchmark.md）：
 * - `box`（坐标）：AI 用 ref 操作，坐标无用；viewer 截图裁剪用另一套 box
 * - `actions`（动作数组）：可由 role/tag 推导，actOnPage 不读取
 * - `visible`：默认只采集可见元素，全为 true，零信息量
 */
export interface AgentTarget {
  ref: string;
  selector: string;
  role: string;
  name: string;
  tag: string;
  /** 是否可用；false 时 compact 文本输出 disabled 标签 */
  enabled: boolean;
  /** 是否可编辑（input/textarea/select/contenteditable）；compact 输出 editable 标签 */
  editable: boolean;
  /** checkbox/radio 的选中态；compact 输出 checked/unchecked 标签 */
  checked?: boolean;
  /** 可编辑元素的当前值（截断 120 字符） */
  value?: string;
  /** #558: 页面内 WeakMap 为该 DOM 节点分配的稳定标识（重排不变，删建变化） */
  nodeToken?: string;
  /** #558: 所属业务记录标识（data-draft-id/data-record-id/data-id 等，或列表行文本指纹） */
  recordKey?: string;
  /** #558: 观测时所在文档的实例标识（页面或 iframe 导航后变化） */
  docToken?: string;
}

export interface AgentObservation {
  url: string;
  title: string;
  /** 页面状态哈希；actOnPage 用它做 ref staleness（过期）检测 */
  screenHash: string;
  /** #558: 单调递增的观测轮次标识（如 obs-1），跨步骤动作可据此绑定来源观察 */
  observationId?: string;
  /** #558: 观测时所在文档的实例标识 */
  docToken?: string;
  /** #558: 局部观察（--selector root）的根选择器；未指定表示整页观察 */
  root?: string;
  /**
   * 页面（或 --selector 限定的范围）里一共采集到多少个目标；targets 只装了前 limit 个。
   * 没有这个字段时按 targets.length 算。
   */
  total?: number;
  targets: AgentTarget[];
  compact?: string;
  selectors?: Record<string, string>;
  /**
   * 文本模式下连 targets 的详尽字段一起输出（`snapshot --verbose`）。
   * 没有这个字段时，文本模式只输出 compact（#581）；`--json` 始终两者都有。
   */
  verbose?: boolean;
}

// 保留 AgentTargetAction 类型供 actOnPage/waitForPage 的 action 参数校验使用
export type AgentTargetAction =
  | 'click'
  | 'fill'
  | 'type'
  | 'press'
  | 'select'
  | 'check'
  | 'hover';

export type AgentActionType =
  | 'click'
  | 'fill'
  | 'type'
  | 'press'
  | 'select'
  | 'check'
  | 'hover';

export interface AgentActionInput {
  action: AgentActionType;
  ref?: string;
  /** #558: 显式指定 ref 来自哪一轮观察（也可直接写成 @obs-1:e1） */
  observationId?: string;
  selector?: string;
  /** #558: 写入前提——要求目标所属业务记录（recordKey）匹配 */
  expectRecord?: string;
  /** #558: 写入前提——要求目标可见文本/名称包含该子串 */
  expectText?: string;
  value?: string;
  key?: string;
  force?: boolean;
  timeout?: number;
}

export type StaleRefReason =
  | 'stale_document'
  | 'stale_node'
  | 'stale_record'
  | 'retired_ref'
  | 'not_found';

export interface AgentActionResult {
  action: AgentActionType;
  selector: string;
  ref?: string;
  observationId?: string;
  currentObservationId?: string;
  success: boolean;
  reason?: string;
  staleReason?: StaleRefReason;
  message?: string;
  stale?: boolean;
  screenHash?: string;
  target?: AgentTarget;
}

export type AgentWaitState = 'attached' | 'detached' | 'visible' | 'hidden';
export type AgentLoadState = 'load' | 'domcontentloaded' | 'networkidle';

export interface AgentWaitInput {
  selector?: string;
  state?: AgentWaitState;
  text?: string;
  url?: string;
  load?: AgentLoadState;
  fn?: string;
  screenHashChanged?: string;
  timeout?: number;
  pollInterval?: number;
}

export interface AgentWaitResult {
  success: boolean;
  matched: 'selector' | 'text' | 'url' | 'load' | 'fn' | 'screenHashChanged';
  timeout: number;
  elapsed: number;
  screenHash?: string;
  message?: string;
}
