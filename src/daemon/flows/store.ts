import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { accountsDirectory, localAccount, type LocalAccount } from '../../browser/local-accounts.js';
import { accountFile, enqueueForm, saveForm, type AccountWork, type Flow, type WorkItem, type WorkView } from './model.js';
import { FlowGuard } from './surface.js';

export function pending(job: WorkItem) {
  return job.state !== 'completed' && job.state !== 'cancelled';
}

export function writeAccountData(file: string, work: object) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(work), { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch { /* renamed or never created */ }
  }
}

function readAccountWork(path: string, { name, createdAt }: LocalAccount): AccountWork {
  if (!existsSync(path)) return { version: 1, session: name, createdAt, flows: [], jobs: [] };
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error();
    const work = accountFile.parse(JSON.parse(readFileSync(path, 'utf8')));
    if (work.createdAt !== createdAt || work.session !== name) throw new Error();
    return work;
  } catch { throw new FlowGuard('账号流程文件损坏或不匹配。原文件已保留。'); }
}

function workView(data: AccountWork): WorkView {
  return {
    flows: data.flows.map(({ actions, route: _route, binding, ...rest }) => ({
      ...rest, steps: actions.map(a => a.label), ...(binding ? { guarded: true, validated: binding.verified } : {}),
    })),
    jobs: data.jobs,
  };
}

/** An offline asset listing must not acquire the profile, replay, or repair a journal. */
export function offlineWork(account: LocalAccount): WorkView {
  if (localAccount(account.name)?.createdAt !== account.createdAt) throw new FlowGuard('账号资料已变化。');
  return workView(readAccountWork(join(accountsDirectory(), account.name, 'workflows.json'), account));
}

/**
 * The running Chromium owns the exclusive profile lock. Reopen the journal only
 * for a live matching account, never from an untrusted path or offline alias.
 */
export class WorkStore {
  private data: AccountWork;
  private readonly path: string;
  private readonly verify: () => void;
  private cached?: WorkView;

  constructor(account: LocalAccount) {
    const { name, createdAt } = account;
    this.verify = () => {
      if (localAccount(name)?.createdAt !== createdAt) throw new FlowGuard('账号资料已更换，请重新打开浏览器。');
    };
    this.verify();
    this.path = join(accountsDirectory(), name, 'workflows.json');
    this.data = readAccountWork(this.path, account);
    if (this.data.flows.some(f => f.pendingClick) || this.data.jobs.some(t => pending(t) && t.state !== 'blocked')) {
      this.change(d => {
        for (const flow of d.flows) {
          if (!flow.pendingClick) continue;
          flow.auto = false;
          if (flow.binding) flow.binding.verified = false;
          flow.issue = '上次第 ' + flow.pendingClick + ' 步的点击结果未确认。' +
            (flow.binding ? '请核对页面，重新演示并复检。' : '请先核对页面，再决定是否重新启用。');
          flow.failures++;
          flow.updated = Math.max(Date.now(), flow.updated + 1);
          delete flow.pendingClick;
        }
        for (const t of d.jobs) {
          if (!pending(t) || t.state === 'blocked') continue;
          t.state = 'blocked';
          t.updated = Math.max(Date.now(), t.updated + 1);
          t.reason = t.uncertain ? '上次操作结果未确认，恢复时先由你核对。' : '服务已重启，请核对账号和页面后恢复。';
        }
      });
    }
  }

  private change(fn: (draft: AccountWork) => void) {
    this.verify();
    const next = structuredClone(this.data);
    fn(next);
    if (!accountFile.safeParse(next).success) throw new FlowGuard('流程或任务状态无效，未写入。');
    try { writeAccountData(this.path, next); }
    catch { throw new FlowGuard('无法保存进度，工作台已停止自动操作。请检查磁盘和权限。'); }
    this.data = next;
    this.cached = undefined;
  }

  view(): WorkView {
    return this.cached ??= workView(this.data);
  }

  flow(key: string) {
    return this.data.flows.find(f => f.key === key);
  }

  save(form: unknown, capture: Pick<Flow, 'site' | 'route' | 'actions'>, binding?: string) {
    const parsed = saveForm.safeParse(form);
    if (!parsed.success) throw new FlowGuard('请检查流程名称、标识及复用选项。');
    const { key, title, auto, replace } = parsed.data;
    const prior = this.flow(key);
    if (prior?.revision !== replace) throw new FlowGuard('该标识已使用或版本已变化。请刷新后重试。');
    const flow: Flow = {
      key, title, auto, ...capture,
      ...(binding ? { binding: { digest: binding, verified: false }, auto: false, issue: '尚未通过原插件复检。若任务已中断，请重新演示。' } : {}),
      revision: randomUUID(), updated: Date.now(), successes: 0, failures: 0,
    };
    this.change(d => {
      d.flows = d.flows.filter(f => f.key !== key);
      if (d.flows.length >= 64) throw new FlowGuard('此账号最多保留 64 个流程。');
      d.flows.unshift(flow);
    });
    return flow;
  }

  // A demonstration is never eligible until the ORIGINAL read-only check passes.
  confirm(flow: Flow, enable: boolean, issue?: string) {
    this.change(d => {
      const saved = d.flows.find(f => f.key === flow.key && f.revision === flow.revision);
      if (!saved?.binding || saved.binding.verified) throw new FlowGuard('演示已变更，请重新核对。');
      saved.binding.verified = !issue;
      saved.auto = !issue && enable && saved.updated === flow.updated;
      saved.issue = issue;
      if (issue) saved.failures++;
      saved.updated = Math.max(Date.now(), saved.updated + 1);
    });
  }

  configure(key: unknown, revision: unknown, action: unknown) {
    const flow = this.data.flows.find(f => f.key === key && f.revision === revision);
    if (!flow) throw new FlowGuard('流程已变更，请刷新。');
    if (flow.binding && !flow.binding.verified && action === true) throw new FlowGuard('插件未验证此演示，请先重新演示。');
    if (flow.pendingClick && action === true) throw new FlowGuard('上次操作仍需核对，请刷新。');
    this.change(d => {
      if (action === 'remove') {
        d.flows = d.flows.filter(f => f.key !== key);
      } else {
        if (typeof action !== 'boolean') throw new FlowGuard('请选择是否允许自动复用。');
        const target = d.flows.find(f => f.key === key)!;
        target.auto = action;
        target.updated = Math.max(Date.now(), target.updated + 1);
      }
    });
  }

  // Record the same uncertainty for a one-off assist and for a queued job.
  // Never leave an authorized flow eligible after a crash during a click.
  checkpoint(flow: Flow, verified: number, uncertain: boolean, jobId?: string) {
    this.change(d => {
      const current = d.flows.find(f => f.revision === flow.revision && f.key === flow.key);
      if (!current?.auto) throw new FlowGuard('流程已停用或变更。');
      if (uncertain) current.pendingClick = verified + 1;
      else delete current.pendingClick;
      if (jobId) {
        const job = d.jobs.find(t => t.id === jobId && t.state === 'running');
        if (!job || job.steps[job.index]?.revision !== flow.revision) throw new FlowGuard('任务步骤已变更。');
        job.verified = verified;
        job.uncertain = uncertain;
        job.updated = Math.max(Date.now(), job.updated + 1);
      }
    });
  }

  outcome(flow: Flow, issue?: string) {
    if (this.flow(flow.key)?.revision !== flow.revision) return;
    this.change(d => {
      const target = d.flows.find(f => f.key === flow.key)!;
      delete target.pendingClick;
      if (issue) {
        if (target.binding) target.binding.verified = false;
        target.issue = issue;
        target.failures++;
        target.auto = false;
      } else {
        delete target.issue;
        target.successes++;
      }
      target.updated = Math.max(Date.now(), target.updated + 1);
    });
  }

  enqueue(input: unknown) {
    const parsed = enqueueForm.safeParse(input);
    if (!parsed.success) throw new FlowGuard('请提供任务名称和 1 至 12 个步骤。');
    const { title, steps, revisions } = parsed.data;
    const job: WorkItem = {
      id: randomUUID(), title, state: 'queued', created: Date.now(), updated: Date.now(),
      steps: steps.map((key, i) => {
        if (key === 'review') return { key };
        const flow = this.flow(key);
        if (!flow) throw new FlowGuard('找不到此账号的流程，请先保存。');
        if (flow.binding) throw new FlowGuard('此流程必须通过原插件检查调用。');
        if (revisions && revisions[i] !== flow.revision) throw new FlowGuard('流程版本已变化，请刷新后重新编排。');
        return { key, revision: flow.revision };
      }),
      index: 0, verified: 0, uncertain: false,
    };
    this.change(d => {
      if (d.jobs.filter(pending).length >= 20) throw new FlowGuard('此账号的任务队列已满。');
      if (d.jobs.length >= 60) d.jobs.splice(d.jobs.findIndex(t => !pending(t)), 1);
      d.jobs.push(job);
    });
    return job;
  }

  head() { return this.data.jobs.find(pending); }

  update(id: string, patch: Partial<Pick<WorkItem, 'index' | 'state' | 'reason' | 'verified' | 'uncertain'>>) {
    this.change(d => {
      const t = d.jobs.find(t => t.id === id && pending(t));
      if (!t) throw new FlowGuard('任务已结束或不存在。');
      Object.assign(t, patch, { updated: Math.max(Date.now(), t.updated + 1) });
    });
  }
}
