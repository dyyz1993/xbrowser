export type { BrowserLaunchOptions, ManagedSession, SessionDiskMeta } from './state.js';
export {
  createBrowser,
  findTargetPage,
  resolveLaunchOpts,
} from './connection.js';
export {
  buildSessionDiskMeta,
  extractBrowserInstanceId,
  extractSessionBinding,
  getSessionDir,
  saveSessionDiskMeta,
  readSessionDiskMeta,
  deleteSessionDiskMeta,
} from './state.js';
export {
  buildRestoreTips,
  findOrRestoreSession,
  restoreSessionDetailed,
  SessionRestoreError,
  type RestoreCandidate,
  type RestoreSessionOptions,
  type RestoreSessionResult,
  type SessionRestoreFailure,
  type SessionRestoreFailureCode,
} from './restore.js';
export {
  getAllSessions,
  getSessionById,
  setActivePage,
} from './lifecycle.js';
