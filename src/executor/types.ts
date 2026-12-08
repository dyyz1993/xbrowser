import type { Tip } from '@dyyz1993/xcli-core';

export interface HookOutput {
  _hook: string;
  [key: string]: unknown;
}

export interface ExecutionResult {
  success: boolean;
  data: unknown;
  message?: string;
  duration: number;
  tips?: Tip[];
  hookOutputs?: HookOutput[];
  error?: { code: string; level: string };
}

export interface ChainOptions {
  cdpEndpoint?: string;
  sessionName?: string;
  fileMode?: boolean;
  frame?: string;
  fixedSession?: boolean;
  handoff?: () => Promise<boolean>;
  /** --headed: the chain's session gets a hidden headed browser */
  headed?: boolean;
  /** --cloud: the chain's session gets a remote cloud browser (wins over --headed) */
  cloud?: boolean;
  /** --bridge: the chain's steps run in the user's own Chrome (chrome-bridge), never a local browser */
  bridge?: boolean;
}

export interface ChainStepResult {
  command: string;
  raw: string;
  success: boolean;
  data: unknown;
  message?: string;
  duration: number;
  tips?: Tip[];
  hookOutputs?: HookOutput[];
}

export interface ChainExecutionResult {
  success: boolean;
  steps: ChainStepResult[];
  totalDuration: number;
  stoppedAt?: number;
  stoppedReason?: string;
}
