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
  /** Run all steps in this process, including page plugins, without daemon forwarding. */
  inProcess?: boolean;
  /** Working directory for relative screenshot paths in forwarded chains. */
  outputDir?: string;
  cdpEndpoint?: string;
  sessionName?: string;
  fileMode?: boolean;
  frame?: string;
  fixedSession?: boolean;
  handoff?: () => Promise<boolean>;
  guard?: (key: string, args: string[]) => Promise<{ success: boolean; data: unknown; message: string }>;
  onPlugin?: (site: object, command: string, value: unknown, duration: number) => void;
  assist?: (key?: string) => Promise<import('../daemon/flows/model.js').AssistResult>;
  /** Safe pause point between two commands, before any plugin lookup or browser input. */
  beforeStep?: (info: { step: number; total: number; command: string; flowKey?: string }) => Promise<void>;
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
