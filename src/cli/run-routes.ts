import { readCommandFile } from '../stdin.js';
import { errMsg } from '../utils/error.js';
import { executeChain } from '../executor.js';
import { outputEnvelope, outputError } from './output.js';
import { cappedChain } from './chain-output.js';
import { stepTextLines } from './chain-step-text.js';
import { forwardManagedRun } from '../client/daemon-client.js';
import { sanitizeSessionName } from '../utils/session-name.js';
import { runManifest, runNamedJobs as schedule } from './managed-jobs.js';

export function runNamedJobs(jobs: Parameters<typeof schedule>[0], limit: number, run = forwardManagedRun) {
  return schedule(jobs, limit, run);
}

export async function handleManagedRunFile(filePath: string, options: { sessionName: string; parallel?: unknown; mode: string }) {
  try {
    if (filePath.endsWith('.json')) {
      const { success, results, message } = await runManifest(filePath, options.parallel, forwardManagedRun);
      // #571: each job's step returns are capped like any other chain's
      const outputMode = options.mode === 'yaml' ? 'yaml' : options.mode === 'json' ? 'json' : 'text';
      const cappedJobs = results.map((job) => (job.result ? { ...job, result: cappedChain(job.result, outputMode) } : job));
      outputEnvelope({ success, data: { jobs: cappedJobs }, message }, { command: 'run' }, options.mode);
      if (!success) process.exitCode = 1;
      return;
    }
    if (options.parallel !== undefined) throw new Error('--parallel requires a JSON job manifest');
    const commands = readCommandFile(filePath);
    if (commands.length === 0) throw new Error('No commands found in file');
    const session = sanitizeSessionName(options.sessionName);
    const result = await forwardManagedRun(commands.join(' ; '), session, true);
    const failed = result.steps.find(step => !step.success);
    const message = result.success ? undefined : (result.stoppedReason ?? failed?.message ?? 'Run failed');
    const outputMode = options.mode === 'yaml' ? 'yaml' : options.mode === 'json' ? 'json' : 'text';
    outputEnvelope({ success: result.success, data: cappedChain(result, outputMode), message }, { command: 'run', session }, options.mode);
    if (!result.success) process.exitCode = 1;
  } catch (error) {
    outputEnvelope({ success: false, data: null, message: errMsg(error) }, { command: 'run' }, options.mode);
    process.exitCode = 1;
  }
}

export async function handleRun(
  filePath: string,
  options?: { cdpEndpoint?: string; sessionName?: string }
): Promise<void> {
  let commands: string[];
  try {
    commands = readCommandFile(filePath);
  } catch (e) {
    outputError(`Failed to read file '${filePath}': ${errMsg(e)}`);
    return;
  }

  if (commands.length === 0) {
    outputError('No commands found in file');
    return;
  }

  // Join with `;` (sequence, non-short-circuiting) — NOT `&&`.
  // Each line in the file should execute independently; using `&&` would stop
  // the whole run as soon as one line fails. This mirrors how stdin multi-line
  // input is joined (see AGENTS.md §22.1 — the same bug was fixed there).
  const chain = commands.join(' ; ');
  const chainResult = await executeChain(chain, {
    cdpEndpoint: options?.cdpEndpoint,
    sessionName: options?.sessionName,
    fileMode: true,
  });

  // #571: the same output cap as every other way of running a chain — a big
  // step return is cut to a head and its full text written to a file. `--full`
  // on the command line turns it off (the router's module switch).
  const shown = cappedChain(chainResult, 'text');
  for (const [index, rawStep] of chainResult.steps.entries()) {
    const step = shown.steps[index];
    if (step.success) {
      process.stdout.write(`[OK] ${step.raw}\n`);
      for (const line of stepTextLines(step.data)) process.stdout.write(`${line}\n`);
      // Cut on this step: say where the full text went (run prints no other tips)
      if (step.data !== rawStep.data && step.tips?.length) {
        const notice = step.tips[step.tips.length - 1];
        const text = typeof notice === 'string' ? notice : notice.message;
        if (text) process.stdout.write(`  💡 ${text}\n`);
      }
    } else {
      outputError(`[FAIL] ${step.raw}: ${step.message}`);
    }
  }

  if (chainResult.stoppedReason) {
    outputError(`Stopped: ${chainResult.stoppedReason}`);
  }

  // 不在这里 process.exit()：上面刚写出去的步骤输出可能还没刷到管道上（POSIX 上是异步写），
  // 立刻退出会丢掉后半段。交给 bin/cli.ts 的 finally，它会先等输出写完再退出。
  if (!chainResult.success) process.exitCode = 1;
}
