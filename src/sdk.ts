import { findSession } from './browser.js';
import { executeCommand as runCommand, executeChain as runChain } from './executor.js';
import type { ChainOptions, ExecutionResult, ChainExecutionResult } from './executor/types.js';

/**
 * A session opened through the Node API belongs to this process. Forwarding
 * its next step to the CLI daemon would open an unrelated tab of the same name.
 * Keep the existing daemon default for callers without an in-process session.
 */
export function executeCommand(
  command: string,
  params: Record<string, unknown>,
  sessionName = 'default',
  options?: Parameters<typeof runCommand>[3],
): Promise<ExecutionResult> {
  const inProcess = options?.inProcess ?? Boolean(findSession(sessionName));
  return runCommand(command, params, sessionName, { ...options, inProcess });
}

export function executeChain(input: string, options?: ChainOptions): Promise<ChainExecutionResult> {
  const inProcess = options?.inProcess ?? Boolean(findSession(options?.sessionName || 'default'));
  return runChain(input, { ...options, inProcess });
}
