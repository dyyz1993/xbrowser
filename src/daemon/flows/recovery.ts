import type { ManagedSession } from '../../browser/state.js';
import { getActiveHandoffGate } from '../../human-handoff-gate.js';
import type { SessionControl } from '../session-control.js';
import type { ControlEventType } from '../control-events.js';
import { loadAssertion, type GuardSpec, type Probe } from './assertion.js';
import type { Flow } from './model.js';
import { play } from './player.js';
import { newRun, type Diagnosis, type Phase, type PluginRun, type RunJournal } from './runs.js';
import type { WorkStore } from './store.js';
import { FlowGuard, PageChallenge, readSurface } from './surface.js';

export interface RecoveryHost {
  control: SessionControl;
  store: WorkStore;
  journal: RunJournal;
  current(): boolean;
  ask(reason: string): Promise<boolean>;
}

const blocked: Record<Diagnosis, string> = {
  ok: '原插件检查通过。', condition: '目标状态仍未达成，请检查页面和条件。',
  structure: '插件返回格式异常，请检查插件版本。', login: '仍需要登录。', human: '页面需要人工验证。',
  permission: '当前账号无权访问。', transient: '网络或页面暂时不可用。',
  invalid: '请检查选择器和参数。', unavailable: '请安装并加载 assert 1.0.0，确认没有同名项目插件覆盖。',
  failed: '插件执行异常。', changed: '页面或标签页已切换。', timeout: '等待人工处理超时。',
  stopped: '无法安全确认操作结果，请检查当前页面。',
};
export function guardMessage(result: Diagnosis) {
  return blocked[result] + (result === 'ok' ? '' : ' 已停止后续步骤。');
}

const elapsed = (start: number) => Math.max(0, Math.round(performance.now() - start));

/** Exactly one automatic attempt and at most one human wait. Nothing after the guard can run on a failed recheck. */
export class Recovery {
  private readonly run: PluginRun;
  private readonly page: ManagedSession['page'];
  private initialRoute?: string;
  private probe?: Probe;
  private saved?: { flow: Flow; enable: boolean };
  private goal = '';
  private teaching = false;

  constructor(
    private readonly session: ManagedSession,
    private readonly spec: GuardSpec,
    private readonly host: RecoveryHost,
  ) {
    this.page = session.page;
    this.run = newRun('assert', 'unknown', 'assert', spec.key);
  }

  save(input: Record<string, unknown>, capture: Pick<Flow, 'site' | 'route' | 'actions'>) {
    if (!this.teaching || !this.probe || input.key !== this.spec.key || capture.route !== this.initialRoute ||
      this.page !== this.session.page || this.saved) throw new FlowGuard('请在原检查页面完成一次演示。');
    const flow = this.host.store.save(input, capture, this.probe.digest);
    this.saved = { flow, enable: input.auto === true };
    this.phase('waiting');
    return flow;
  }

  private emit(type: ControlEventType, diagnosis?: Diagnosis) {
    const { id, flow } = this.run;
    this.host.control.events.emit(this.session.name, type, { runId: id, flow, diagnosis });
  }

  private phase(phase: Phase) {
    const { at, id, plugin, command, flow, trigger, fallback } = this.run;
    this.host.journal.active = { at, id, plugin, command, flow, trigger, fallback, phase,
      ...(this.saved ? { savedRevision: this.saved.flow.revision } : {}),
    };
  }

  private current() {
    return this.host.current() && this.page === this.session.page && !this.host.control.status(this.session.name)
      && !getActiveHandoffGate(this.session.name);
  }

  private async inspect(probe: Probe, initial: boolean): Promise<Diagnosis> {
    if (!this.current()) return 'changed';
    if (!initial) {
      this.phase('verifying');
      this.emit('plugin_verifying');
    }
    const start = performance.now();
    try {
      const before = await readSurface(this.page);
      this.initialRoute ??= before.route;
      if (before.route !== this.initialRoute || !this.current()) return 'changed';
      this.run.checks++;
      const { result, count } = await probe.check();
      if (!this.current()) return 'changed';
      const after = await readSurface(this.page);
      if (!this.current() || after.route !== before.route) return 'changed';
      if (count !== undefined && this.spec.params.type === 'count') {
        this.goal = (initial ? '初检 ' : '复检 ') + count + ' 项，预期 ' + this.spec.params.expected + ' 项。';
      }
      if (result === 'ok' && this.saved && after.state !== this.saved.flow.actions.at(-1)?.after) return 'changed';
      return result;
    } catch (err) {
      if (!(err instanceof PageChallenge)) return 'stopped';
      this.initialRoute ??= err.route;
      return err.kind;
    } finally {
      if (initial) this.run.checkMs += elapsed(start);
      else this.run.verifyMs += elapsed(start);
    }
  }

  async execute(load = loadAssertion): Promise<PluginRun> {
    const { run, host } = this;
    const start = performance.now();
    this.phase('checking');
    this.emit('plugin_check');
    try {
      this.probe = await load(this.session, this.spec);
      if (!this.probe) run.result = run.trigger = 'unavailable';
      else {
        run.version = this.probe.version;
        run.checkMs = elapsed(start);
        run.trigger = await this.inspect(this.probe, true);
        run.result = run.trigger;
      }
      if (run.trigger !== 'ok') {
        this.emit('plugin_failed', run.trigger);
        if (this.probe && this.current()) await this.recover(this.probe);
      }
    } catch {
      run.result = 'stopped';
      if (!run.checks && run.trigger === 'ok') run.trigger = 'stopped';
    } finally {
      if (run.result !== 'ok') run.mode = 'blocked';
      run.totalMs = elapsed(start);
      run.automationMs = Math.max(0, run.totalMs - run.humanMs);
      host.journal.active = undefined;
      host.journal.append(run);
      this.emit(run.result === 'ok' ? 'plugin_passed' : 'plugin_blocked', run.result);
    }
    return run;
  }

  private async recover(probe: Probe) {
    const { run, host, spec } = this;
    const flow = host.store.flow(spec.key);
    if (run.trigger === 'login' || run.trigger === 'human') run.fallback = 'challenge';
    else if (run.trigger !== 'condition') return;
    else if (!flow) run.fallback = 'new';
    else if (flow.binding?.digest !== probe.digest || flow.route !== this.initialRoute) run.fallback = 'different';
    else if (flow.pendingClick) run.fallback = 'uncertain';
    else if (!flow.auto || !flow.binding.verified) run.fallback = 'disabled';
    else {
      await this.replay(probe, flow);
      if (run.result === 'ok' || !this.current()) return;
      if (!['condition', 'human', 'login'].includes(run.result)) return;
    }

    const reasons = {
      new: '请接管演示。', disabled: '此流程未启用，请人工核对。', different: '页面或检查条件已变更。',
      uncertain: '点击结果未确认，请核对，避免重复操作。', drift: '页面与演示不符，已停用旧流程。',
      challenge: '请在原标签页完成登录或验证。', unverified: '回放后检查未通过，已停用旧流程。',
    };
    if (!run.fallback || !this.current()) return;
    this.emit('flow_blocked');
    this.phase('waiting');
    const started = performance.now();
    let solved: boolean;
    try {
      this.teaching = run.fallback !== 'challenge';
      solved = await host.ask([this.teaching && this.goal, reasons[run.fallback]].filter(Boolean).join(' '));
    } finally {
      this.teaching = false;
      run.humanMs = elapsed(started);
    }
    run.result = solved ? await this.inspect(probe, false) : 'timeout';
    if (this.saved) {
      const { flow: saved, enable } = this.saved;
      host.store.confirm(saved, enable, run.result === 'ok' ? undefined : '原检查未通过，未启用演示，请重新核对。');
    }
    if (run.result === 'ok') run.mode = 'human';
  }

  private async replay(probe: Probe, flow: Flow) {
    const { run, host } = this;
    this.phase('recovering');
    this.emit('plugin_recovering');
    this.emit('flow_started');
    const start = performance.now();
    const current = () => {
      const live = host.store.flow(flow.key);
      return this.current() && live?.revision === flow.revision && !!live.auto;
    };
    let pending = false;
    try {
      await play(this.session, flow, 0, {
        current,
        checkpoint: (index, uncertain) => {
          if (!current()) throw new FlowGuard('流程或操作权已变化。');
          // Retain the final uncertain marker until the business assertion has ALSO passed.
          if (uncertain || index < flow.actions.length) host.store.checkpoint(flow, index, uncertain);
          pending = uncertain;
          run.verified = index;
        },
      });
    } catch (err) {
      run.fallback = pending ? 'uncertain' : 'drift';
      if (err instanceof PageChallenge) {
        run.fallback = 'challenge';
        run.result = err.kind;
      }
      host.store.outcome(flow, pending ? '点击结果未确认，请人工核对。' : '流程与当前页面不匹配，已停用。');
      return;
    } finally { run.replayMs = elapsed(start); }
    run.result = await this.inspect(probe, false);
    if (!current()) run.result = 'changed';
    if (run.result === 'ok') {
      host.store.outcome(flow);
      run.mode = 'automatic';
      this.emit('flow_verified');
    } else {
      run.fallback = run.result === 'human' || run.result === 'login' ? 'challenge' : 'unverified';
      host.store.outcome(flow, '回放结束后插件复检未通过，已停用。');
    }
  }
}
