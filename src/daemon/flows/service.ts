import type { ManagedSession } from '../../browser/state.js';
import { getActiveHandoffGate } from '../../human-handoff-gate.js';
import type { SessionControl, StepBoundary } from '../session-control.js';
import type { SessionActivityTracker } from '../session-activity.js';
import { keySchema, type AssistResult, type WorkView, type WorkItem } from './model.js';
import { play } from './player.js';
import { FlowGuard, readSurface } from './surface.js';
import { WorkStore } from './store.js';
import { guardSpec, type GuardSpec } from './assertion.js';
import { Recovery } from './recovery.js';
import { RunJournal } from './runs.js';

type WaitForHuman = (session: ManagedSession, reason: string, timeout?: number, signal?: AbortSignal) => Promise<boolean>;
const safeReason = (err: unknown) => err instanceof FlowGuard ? err.message : '无法核对操作结果，请人工处理。';

/** Shared execution path for managed CLI chains and the local, durable task queue. */
export class FlowService {
  private readonly guards = new WeakMap<ManagedSession, Recovery>();
  private readonly journals = new WeakMap<ManagedSession, RunJournal>();
  private readonly stores = new WeakMap<ManagedSession, WorkStore>();
  private readonly active = new WeakMap<ManagedSession, { id: string; stop: AbortController }>();
  private readonly faults = new WeakMap<ManagedSession, string>();

  constructor(
    private readonly control: SessionControl,
    private readonly find: (name: string) => ManagedSession | undefined,
    private readonly activity: SessionActivityTracker,
    private readonly ask: WaitForHuman,
  ) {
    control.onIdle = name => {
      const session = this.find(name);
      if (session && this.stores.has(session)) this.kick(session);
    };
  }

  private store(session: ManagedSession) {
    if (!session.account || this.find(session.name) !== session || this.control.transitioning(session.name)) {
      throw new FlowGuard('请先打开对应的本机独立账号。');
    }
    let store = this.stores.get(session);
    if (!store) {
      store = new WorkStore(session.account);
      this.stores.set(session, store);
    }
    return store;
  }

  private journal(session: ManagedSession) {
    if (!session.account || this.find(session.name) !== session) throw new FlowGuard('请先打开此本机账号。');
    let journal = this.journals.get(session);
    if (!journal) {
      journal = new RunJournal(session.account);
      this.journals.set(session, journal);
    }
    return journal;
  }

  observe(name: string, site: object, command: string, value: unknown, ms: number) {
    const session = this.find(name);
    if (!session?.account) return;
    try { this.journal(session).observe(site, command, value, ms); }
    catch { /* Diagnostic storage must never cause a plugin retry. */ }
  }

  async guard(session: ManagedSession, spec: GuardSpec, reason: string, timeout?: number) {
    if (this.guards.has(session)) throw new FlowGuard('此账号正在执行检查。');
    const guard = new Recovery(session, spec, {
      store: this.store(session), journal: this.journal(session), control: this.control,
      current: () => this.find(session.name) === session && !this.control.transitioning(session.name),
      ask: hint => this.ask(session, [hint, reason].filter(Boolean).join(' '), timeout),
    });
    this.guards.set(session, guard);
    try { return await guard.execute(); }
    finally { this.guards.delete(session); }
  }

  view(session: ManagedSession, full = false): WorkView {
    try {
      const view = this.store(session).view();
      const monitor = this.journal(session).view(full);
      const work = full || monitor.active || monitor.last || monitor.error ? { ...view, monitor } : view;
      const fault = this.faults.get(session);
      return fault ? { ...work, error: fault } : work;
    } catch (err) {
      return { flows: [], jobs: [], error: safeReason(err) };
    }
  }

  async action(session: ManagedSession, input: Record<string, unknown>) {
    const store = this.store(session);
    switch (input.action) {
      case 'guard': {
        const parsed = guardSpec.safeParse(input.spec);
        if (!parsed.success) throw new FlowGuard('请检查流程标识、选择器和参数。');
        if (this.control.busy(session.name) || store.head()) throw new FlowGuard('请等待当前任务结束，或先处理队首任务。');
        const spec = parsed.data;
        const finish = this.activity.beginCommand(session.name, 'guard');
        void this.control.track(session.name, async boundary => {
          await boundary({ command: 'guard', title: '检查 ' + spec.key, step: 1, total: 1, flowKey: spec.key });
          await this.guard(session, spec, '', 300);
        }).catch(err => this.faults.set(session, safeReason(err))).finally(() => finish({ clearNeedsHuman: true }));
        return { key: spec.key };
      }
      case 'reset':
        this.control.editDraft(session, input, true);
        return {};
      case 'save': {
        const draft = this.control.editDraft(session, input);
        if (draft.saving) throw new FlowGuard('正在保存中。');
        const page = session.page;
        draft.saving = true;
        try {
          const capture = await draft.finish(page);
          if (draft !== this.control.editDraft(session, input) || session.page !== page || draft.view.issue ||
            capture.actions.length !== draft.view.labels.length) throw new FlowGuard('操作已变化，请重新核对。');
          const guard = this.guards.get(session);
          const flow = guard ? guard.save(input, capture) : store.save(input, capture);
          draft.markSaved(flow.key);
          this.control.events.emit(session.name, 'flow_saved', { flow: flow.key, handoffId: String(input.handoffId) });
          return { key: flow.key, auto: flow.auto };
        } finally { draft.saving = false; }
      }
      case 'configure':
        store.configure(input.key, input.revision, input.value);
        return {};
      case 'enqueue': {
        const task = store.enqueue(input);
        this.control.events.emit(session.name, 'task_queued', { taskId: task.id });
        this.kick(session);
        return { id: task.id };
      }
      case 'resume':
      case 'cancel': {
        const job = store.view().jobs.find(j => j.id === input.taskId && j.updated === input.updated);
        const running = this.active.get(session);
        const cancelWait = job && job.state === 'waiting' && input.action === 'cancel' && running?.id === job.id;
        if (!job || (!cancelWait && job.state !== 'queued' && job.state !== 'blocked')) {
          throw new FlowGuard('任务状态已变更，请刷新。');
        }
        if (cancelWait && !this.control.canCancelWait(session.name)) {
          throw new FlowGuard('接管中，请先退出接管再取消任务。');
        }
        if (input.action === 'resume') {
          if (job.state !== 'blocked' || job !== store.head()) throw new FlowGuard('请先处理队首任务。');
          store.update(job.id, { state: 'queued', reason: undefined });
          this.control.events.emit(session.name, 'task_queued', { taskId: job.id });
        } else {
          store.update(job.id, { state: 'cancelled', reason: undefined });
          if (cancelWait) running.stop.abort();
          this.control.events.emit(session.name, 'task_cancelled', { taskId: job.id });
        }
        this.kick(session);
        return {};
      }
      default: throw new FlowGuard('不支持的操作。');
    }
  }

  /** A keyless assist only selects an exact, unambiguous, user-authorized match. */
  async match(session: ManagedSession) {
    const store = this.store(session);
    const page = session.page;
    const surface = await readSurface(page);
    if (this.find(session.name) !== session || page !== session.page) throw new FlowGuard('页面已切换。');
    return store.view().flows.filter(item => {
      const flow = store.flow(item.key)!;
      const first = flow.actions[0];
      return !flow.binding && flow.auto && !flow.pendingClick && surface.site === flow.site && surface.route === flow.route && surface.state === first.before
        && surface.targets.some(t => t.target === first.target && t.label === first.label);
    }).map(item => item.key);
  }

  /** An assist step is allowed to use an approved flow. A handoff never is. */
  async assist(
    session: ManagedSession, requested: string | undefined, reason: string, timeout?: number, job?: WorkItem,
  ): Promise<AssistResult> {
    const name = session.name;
    const store = this.store(session);
    let key = requested;
    if (key === undefined && !job) {
      let issue = '';
      try {
        const matches = await this.match(session);
        if (matches.length === 1) key = matches[0];
        else issue = matches.length ? '有多个适用流程，请人工选择操作。' : '未匹配到已授权的流程，请接管并演示。';
      } catch (err) { issue = safeReason(err); }
      if (!key) {
        this.control.events.emit(name, 'flow_blocked');
        if (this.find(name) !== session) return { success: false, mode: 'stopped', verified: 0, reason: issue };
        const solved = await this.ask(session, [issue, reason].filter(Boolean).join(' '), timeout);
        return { success: solved, mode: solved ? 'human' : 'timeout', verified: 0, reason: issue };
      }
    }
    if (!key || !keySchema.safeParse(key).success) throw new FlowGuard('无效的流程标识。');
    const flow = store.flow(key);
    let verified = job?.verified ?? 0;
    let uncertain = job?.uncertain ?? false;
    let issue: string;
    if (uncertain) issue = '上次操作结果未确认。请先核对页面，避免重复操作。';
    else if (!flow) issue = '还没有此流程，请先演示。';
    else if (flow.binding) throw new FlowGuard('此流程绑定了插件检查，请使用 guard 调用。');
    else if (job && job.steps[job.index].revision !== flow.revision) issue = '任务指定的流程版本已更改。';
    else if (flow.pendingClick) issue = '上次操作的结果未确认，请人工核对。';
    else if (!flow.auto) issue = '此流程未启用自动复用。';
    else {
      this.control.events.emit(name, 'flow_started', { flow: key, taskId: job?.id, step: verified + 1 });
      const current = () => this.find(name) === session && !this.control.status(name) && !getActiveHandoffGate(name)
        && store.flow(key)?.revision === flow.revision && !!store.flow(key)?.auto;
      try {
        await play(session, flow, verified, {
          current,
          checkpoint: (completed, pending) => {
            if (!current()) throw new FlowGuard('操作权或流程已更改。');
            store.checkpoint(flow, completed, pending, job?.id);
            verified = completed;
            uncertain = pending;
          },
        });
        store.outcome(flow);
        this.control.events.emit(name, 'flow_verified', { flow: key, taskId: job?.id, step: verified });
        return { success: true, mode: 'automatic', flow: key, verified };
      } catch (err) {
        issue = safeReason(err);
        if (uncertain || current()) store.outcome(flow, issue);
      }
    }
    this.control.events.emit(name, 'flow_blocked', { flow: key, taskId: job?.id, step: verified + 1 });
    if (this.find(name) !== session) return { success: false, mode: 'stopped', flow: key, verified, reason: issue };
    if (job) store.update(job.id, { state: 'waiting', uncertain: true, reason: issue });
    const hint = [issue, uncertain ? '本次不会重试，交还表示你已完成本步骤。' : '', reason].filter(Boolean).join(' ');
    const solved = await this.ask(session, hint, timeout, job && this.active.get(session)?.stop.signal);
    return { success: solved, mode: solved ? 'human' : 'timeout', flow: key, verified, reason: issue };
  }

  private kick(session: ManagedSession) {
    if (this.active.has(session) || this.faults.has(session) || this.control.busy(session.name)) return;
    const store = this.stores.get(session);
    const job = store?.head();
    if (!store || this.find(session.name) !== session || job?.state !== 'queued') return;
    this.active.set(session, { id: job.id, stop: new AbortController() });
    void this.drain(session, store)
      .catch(err => this.faults.set(session, safeReason(err)))
      .finally(() => {
        this.active.delete(session);
        this.kick(session);
      });
  }

  /** At most one writer per account. A blocked head stops later work on that account only. */
  private async drain(session: ManagedSession, store: WorkStore) {
    const name = session.name;
    const job = store.head()!;
    const finish = this.activity.beginCommand(name, 'queue');
    try {
      await this.control.track(name, async boundary => {
        store.update(job.id, { state: 'running' });
        this.control.events.emit(name, 'task_started', { taskId: job.id });
        await this.runSteps(session, store, job, boundary);
      });
    } catch (err) {
      if (this.active.get(session)?.stop.signal.aborted) return;
      store.update(job.id, { state: 'blocked', reason: safeReason(err) });
      this.control.events.emit(name, 'task_blocked', { taskId: job.id });
    } finally { finish(); }
  }

  private async runSteps(session: ManagedSession, store: WorkStore, job: WorkItem, boundary: StepBoundary) {
    const total = job.steps.length;
    for (let index = job.index; index < total; index++) {
      const { key } = job.steps[index];
      const manual = key === 'review';
      await boundary({ taskId: job.id, step: index + 1, total, title: job.title, command: manual ? 'handoff' : 'assist',
        ...(!manual ? { flowKey: key } : {}) });
      if (this.find(session.name) !== session) throw new FlowGuard('账号已切换。');
      let solved: boolean;
      if (manual) {
        store.update(job.id, { state: 'waiting', uncertain: true, reason: '需要人工核对' });
        solved = await this.ask(session, '请核对页面，完成后交还 Agent。', 300, this.active.get(session)?.stop.signal);
      } else {
        const step = store.head()!;
        solved = (await this.assist(session, key, '请完成当前流程后交还。', 300, step)).success;
      }
      if (this.active.get(session)?.stop.signal.aborted) return;
      if (!solved) throw new FlowGuard('等待超时。请核对页面后从当前步骤恢复。');
      store.update(job.id, {
        index: index + 1, verified: 0, uncertain: false, reason: undefined,
        state: index + 1 === total ? 'completed' : 'running',
      });
    }
    this.control.events.emit(session.name, 'task_completed', { taskId: job.id, step: total });
  }
}
