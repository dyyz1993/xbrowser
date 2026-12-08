import type { AgentTarget } from './types.js';

interface ActiveRefEntry {
  target: AgentTarget;
  screenHash: string;
  observationId: string;
  docToken?: string;
}

interface ObservationSnapshot {
  observationId: string;
  screenHash: string;
  docToken?: string;
  root?: string;
  targets: Map<string, AgentTarget>;
}

interface RetiredRefEntry {
  observationId: string;
  target: AgentTarget;
}

interface RefSession {
  screenHash: string;
  docToken?: string;
  currentObservationId: string;
  nextObsSeq: number;
  nextRefId: number;
  activeTargets: Map<string, ActiveRefEntry>;
  observations: Map<string, ObservationSnapshot>;
  retiredRefs: Map<string, RetiredRefEntry>;
}

export interface ParsedAgentRef {
  ref: string;
  observationId?: string;
}

export type RefLookupResult =
  | {
      status: 'found';
      ref: string;
      observationId: string;
      currentObservationId: string;
      screenHash: string;
      docToken?: string;
      target: AgentTarget;
    }
  | {
      status: 'retired';
      ref: string;
      observationId: string;
      currentObservationId: string;
      target: AgentTarget;
    }
  | {
      status: 'missing';
      ref: string;
      observationId?: string;
      currentObservationId?: string;
    };

const MAX_OBSERVATIONS_PER_SESSION = 16;
const QUALIFIED_REF_RE = /^@?(?:(obs-\d+):)?(e\d+)$/;
const POSITIONAL_SELECTOR_RE = /:nth-(?:of-type|child)\(/;

const sessions = new Map<string, RefSession>();

export function parseAgentRef(raw: string): ParsedAgentRef {
  const trimmed = raw.trim();
  const match = trimmed.match(QUALIFIED_REF_RE);
  if (match) {
    return {
      ref: match[2],
      ...(match[1] ? { observationId: match[1] } : {}),
    };
  }
  return { ref: trimmed.startsWith('@') ? trimmed.slice(1) : trimmed };
}

export function normalizeAgentRef(ref: string): string {
  return parseAgentRef(ref).ref;
}

function getOrCreateSession(sessionKey: string): RefSession {
  let s = sessions.get(sessionKey);
  if (!s) {
    s = {
      screenHash: '',
      currentObservationId: '',
      nextObsSeq: 1,
      nextRefId: 1,
      activeTargets: new Map(),
      observations: new Map(),
      retiredRefs: new Map(),
    };
    sessions.set(sessionKey, s);
  }
  return s;
}

function isSameIdentity(prev: AgentTarget, next: Omit<AgentTarget, 'ref'>): boolean {
  // Primary: DOM node identity + business record identity (catches both reorder AND virtual-list DOM recycling).
  if (prev.nodeToken && next.nodeToken) {
    if (prev.nodeToken !== next.nodeToken) return false;
    // Virtual-list reuse: same DOM node now renders a different business record -> NOT the same target.
    if (prev.recordKey !== next.recordKey) return false;
    return true;
  }
  // Fallback (e.g. unit-test mocks without nodeToken): only trust non-positional selectors with matching record/tag/role.
  if (POSITIONAL_SELECTOR_RE.test(prev.selector) || POSITIONAL_SELECTOR_RE.test(next.selector)) {
    return false;
  }
  return prev.selector === next.selector
    && prev.tag === next.tag
    && prev.role === next.role
    && prev.recordKey === next.recordKey;
}

/**
 * #558: Record a full or partial observation with monotonic observation IDs and
 * identity-preserving ref assignment.
 *
 * - Same DOM node + same recordKey inherits its previous ref even if the list reordered.
 * - Deleted targets retire their refs (never reassigned to newly inserted/different targets on the same document).
 * - Partial observations (`root` set) merge into active refs without wiping targets outside `root`.
 * - New document (`docToken` changed on a full observation) resets ref numbering to e1 while retaining recent
 *   observation history for explicit `obs-N:eM` lookups.
 */
export function recordObservation(
  sessionKey: string,
  input: {
    screenHash: string;
    docToken?: string;
    root?: string;
    rawTargets: Array<Omit<AgentTarget, 'ref'>>;
  },
): { observationId: string; targets: AgentTarget[] } {
  const session = getOrCreateSession(sessionKey);
  const obsId = `obs-${session.nextObsSeq++}`;
  const isPartial = Boolean(input.root);
  const docChanged = Boolean(session.docToken && input.docToken && session.docToken !== input.docToken);

  if (docChanged && !isPartial) {
    // Full navigation to a new document: retire old refs and restart numbering cleanly at e1.
    for (const [ref, entry] of session.activeTargets) {
      session.retiredRefs.set(ref, { observationId: entry.observationId, target: entry.target });
    }
    session.activeTargets.clear();
    session.nextRefId = 1;
  }

  const usedRefs = new Set<string>();
  const assigned: AgentTarget[] = [];

  for (const rawTarget of input.rawTargets) {
    let inheritedRef: string | undefined;
    if (!docChanged) {
      for (const [ref, entry] of session.activeTargets) {
        if (usedRefs.has(ref)) continue;
        if (isSameIdentity(entry.target, rawTarget)) {
          inheritedRef = ref;
          break;
        }
      }
    }
    const ref = inheritedRef ?? `e${session.nextRefId++}`;
    usedRefs.add(ref);
    const target: AgentTarget = {
      ref,
      ...rawTarget,
      ...(input.docToken && !rawTarget.docToken ? { docToken: input.docToken } : {}),
    };
    assigned.push(target);
  }

  if (isPartial) {
    // Partial observation: update/add targets inside `root`, leave existing refs outside `root` untouched.
    for (const target of assigned) {
      session.retiredRefs.delete(target.ref);
      session.activeTargets.set(target.ref, {
        target,
        screenHash: input.screenHash,
        observationId: obsId,
        docToken: input.docToken,
      });
    }
  } else {
    // Full observation: any previously active ref not matched in this observation is retired (not reused).
    for (const [ref, entry] of session.activeTargets) {
      if (!usedRefs.has(ref)) {
        session.retiredRefs.set(ref, { observationId: entry.observationId, target: entry.target });
      }
    }
    session.activeTargets.clear();
    for (const target of assigned) {
      session.retiredRefs.delete(target.ref);
      session.activeTargets.set(target.ref, {
        target,
        screenHash: input.screenHash,
        observationId: obsId,
        docToken: input.docToken,
      });
    }
  }

  session.screenHash = input.screenHash;
  if (input.docToken) session.docToken = input.docToken;
  session.currentObservationId = obsId;

  session.observations.set(obsId, {
    observationId: obsId,
    screenHash: input.screenHash,
    docToken: input.docToken,
    root: input.root,
    targets: new Map(assigned.map((t) => [t.ref, t])),
  });
  while (session.observations.size > MAX_OBSERVATIONS_PER_SESSION) {
    const oldest = session.observations.keys().next().value;
    if (oldest) session.observations.delete(oldest);
    else break;
  }

  return { observationId: obsId, targets: assigned };
}

export function replaceRefs(sessionKey: string, screenHash: string, targets: AgentTarget[]): void {
  const session = getOrCreateSession(sessionKey);
  const obsId = `obs-${session.nextObsSeq++}`;
  session.activeTargets.clear();
  session.retiredRefs.clear();
  let maxId = 0;
  for (const target of targets) {
    const id = Number(target.ref.slice(1));
    if (Number.isFinite(id) && id > maxId) maxId = id;
    session.activeTargets.set(target.ref, {
      target,
      screenHash,
      observationId: obsId,
      docToken: target.docToken,
    });
  }
  session.nextRefId = Math.max(session.nextRefId, maxId + 1);
  session.screenHash = screenHash;
  session.currentObservationId = obsId;
  session.observations.set(obsId, {
    observationId: obsId,
    screenHash,
    targets: new Map(targets.map((t) => [t.ref, t])),
  });
}

export function lookupRef(
  sessionKey: string,
  rawRef: string,
  explicitObservationId?: string,
): RefLookupResult {
  const parsed = parseAgentRef(rawRef);
  const obsId = explicitObservationId?.trim() || parsed.observationId;
  const session = sessions.get(sessionKey);
  if (!session) {
    return { status: 'missing', ref: parsed.ref, ...(obsId ? { observationId: obsId } : {}) };
  }

  if (obsId) {
    const snapshot = session.observations.get(obsId);
    const target = snapshot?.targets.get(parsed.ref);
    if (!snapshot || !target) {
      const retired = session.retiredRefs.get(parsed.ref);
      if (retired && retired.observationId === obsId) {
        return {
          status: 'retired',
          ref: parsed.ref,
          observationId: obsId,
          currentObservationId: session.currentObservationId,
          target: retired.target,
        };
      }
      return {
        status: 'missing',
        ref: parsed.ref,
        observationId: obsId,
        currentObservationId: session.currentObservationId,
      };
    }
    return {
      status: 'found',
      ref: parsed.ref,
      observationId: snapshot.observationId,
      currentObservationId: session.currentObservationId,
      screenHash: snapshot.screenHash,
      docToken: target.docToken ?? snapshot.docToken,
      target,
    };
  }

  const active = session.activeTargets.get(parsed.ref);
  if (active) {
    return {
      status: 'found',
      ref: parsed.ref,
      observationId: active.observationId,
      currentObservationId: session.currentObservationId,
      screenHash: active.screenHash,
      docToken: active.target.docToken ?? active.docToken,
      target: active.target,
    };
  }

  const retired = session.retiredRefs.get(parsed.ref);
  if (retired) {
    return {
      status: 'retired',
      ref: parsed.ref,
      observationId: retired.observationId,
      currentObservationId: session.currentObservationId,
      target: retired.target,
    };
  }

  return {
    status: 'missing',
    ref: parsed.ref,
    currentObservationId: session.currentObservationId,
  };
}

export function getRefTarget(
  sessionKey: string,
  ref: string,
  explicitObservationId?: string,
): { screenHash: string; target: AgentTarget; observationId?: string; currentObservationId?: string; docToken?: string } | null {
  const result = lookupRef(sessionKey, ref, explicitObservationId);
  if (result.status !== 'found') return null;
  return {
    screenHash: result.screenHash,
    target: result.target,
    observationId: result.observationId,
    currentObservationId: result.currentObservationId,
    docToken: result.docToken,
  };
}

export function clearRefs(sessionKey: string): void {
  sessions.delete(sessionKey);
}

export function clearAllRefs(): void {
  sessions.clear();
}

/**
 * 稳定 ref 继承（兼容既有导出）：按 DOM 节点/业务记录/非位置选择器身份继承旧 ref，
 * 新元素从最大已有编号之后续配。
 */
export function inheritStableRefs(
  key: string,
  rawTargets: Array<Omit<AgentTarget, 'ref'>>,
): AgentTarget[] {
  const prev = sessions.get(key);
  if (!prev || prev.activeTargets.size === 0) {
    return rawTargets.map((target, index) => ({ ...target, ref: `e${index + 1}` }));
  }
  const used = new Set<string>();
  let next = prev.nextRefId;
  return rawTargets.map((target) => {
    for (const [ref, entry] of prev.activeTargets) {
      if (used.has(ref)) continue;
      if (isSameIdentity(entry.target, target)) {
        used.add(ref);
        return { ...target, ref };
      }
    }
    const fresh = `e${next++}`;
    used.add(fresh);
    return { ...target, ref: fresh };
  });
}
