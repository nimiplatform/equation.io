import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  requireNimiRuntime,
  waitForNimiShell,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiRequireRuntimeBlockedResult,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeReason,
  type NimiRequireRuntimeResult,
  type NimiScopeChangeReason,
  type NimiShellElement,
  type NimiShellSlotState,
} from '@nimiplatform/app-shell';

export { isNimiConnectionRequiredResult, isNimiSlotReady, NIMI_CONNECTION_REQUIRED_REASON_CODE };

export const TUTOR_SLOT_ID = 'tutor';

export type RequireRuntimeFn = (options?: NimiRequireRuntimeOptions) => Promise<NimiRequireRuntimeResult>;

export interface NimiSlotSummary {
  readonly modelName: string;
  readonly source: string;
  readonly posture: string;
  readonly ready: boolean;
}

export interface NimiSessionState {
  readonly nimiMode: boolean;
  readonly connected: boolean;
  readonly viewKey: string | null;
  readonly accountLabel: string | null;
  readonly tutorSlot: NimiSlotSummary | null;
}

type SessionListener = (state: NimiSessionState) => void;
type ClearListener = (reason: string) => void;

const sessionListeners = new Set<SessionListener>();
const clearListeners = new Set<ClearListener>();
const activeOperations = new Set<(reason: string) => void>();

let customRequireRuntime: RequireRuntimeFn | null = null;
let initialized = false;
let attachedShell: NimiShellElement | null = null;
let activeScope: NimiAppScope | null = null;
let activeViewKey: string | null = null;

let sessionState: NimiSessionState = {
  nimiMode: false,
  connected: false,
  viewKey: null,
  accountLabel: null,
  tutorSlot: null,
};

export function isNimiRuntimeBuild(): boolean {
  if (
    typeof globalThis !== 'undefined' &&
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__
  ) {
    return true;
  }
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    if (document.querySelector('nimi-shell') !== null) return true;
  }
  const env = (import.meta as { env?: Record<string, unknown> }).env;
  return env?.VITE_NIMI_MODE === '1';
}

export class NimiConnectionRequiredError extends Error {
  readonly code = NIMI_CONNECTION_REQUIRED_REASON_CODE;
  readonly reason: NimiRequireRuntimeReason;
  readonly prompted: boolean;
  readonly slotId?: string;
  readonly feature?: string;

  constructor(result: NimiRequireRuntimeBlockedResult, feature?: string) {
    super(formatConnectionRequiredReason(result.reason, feature, result.slotId));
    this.name = 'NimiConnectionRequiredError';
    this.reason = result.reason;
    this.prompted = result.prompted;
    if (result.slotId !== undefined) this.slotId = result.slotId;
    if (feature !== undefined) this.feature = feature;
  }
}

export function isNimiConnectionRequiredError(error: unknown): error is NimiConnectionRequiredError {
  if (error instanceof NimiConnectionRequiredError) return true;
  if (!error || typeof error !== 'object') return false;
  return (error as { code?: unknown }).code === NIMI_CONNECTION_REQUIRED_REASON_CODE;
}

export function formatConnectionRequiredReason(
  reason: NimiRequireRuntimeReason,
  feature?: string,
  slotId?: string,
): string {
  if (reason === 'slot-unconfigured' || reason === 'slot-blocked') {
    const slot = slotId ?? TUTOR_SLOT_ID;
    return `Configure an available model for the "${slot}" slot in Nimi Center before running ${feature ?? 'AI Math Tutor'}.`;
  }
  if (reason === 'revoked') {
    return 'Your Nimi PC authorization was revoked or paused. Reconnect your Nimi PC in Nimi Center to continue.';
  }
  return `Sign in and connect your Nimi PC in Nimi Center to use ${feature ?? 'this feature'}.`;
}

/** Test seam to inject a mock `requireNimiRuntime` without touching DOM globals. */
export function setRequireRuntimeOverride(fn: RequireRuntimeFn | null): void {
  customRequireRuntime = fn;
}

export async function guardNimiRuntime(options: NimiRequireRuntimeOptions): Promise<NimiRequireRuntimeResult> {
  const fn = customRequireRuntime ?? requireNimiRuntime;
  return fn(options);
}

/** Register an abort hook for an in-flight AI or storage operation; returns unregister function. */
export function registerActiveNimiOperation(abortFn: (reason: string) => void): () => void {
  activeOperations.add(abortFn);
  return () => {
    activeOperations.delete(abortFn);
  };
}

export function abortAllActiveNimiOperations(reason: string): void {
  const ops = [...activeOperations];
  activeOperations.clear();
  for (const abortFn of ops) {
    try {
      abortFn(reason);
    } catch {
      // Best-effort abort during teardown or revocation.
    }
  }
}

export function onNimiSessionCleared(listener: ClearListener): () => void {
  clearListeners.add(listener);
  return () => {
    clearListeners.delete(listener);
  };
}

export function subscribeNimiSession(listener: SessionListener): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

export function getNimiSessionState(): NimiSessionState {
  return sessionState;
}

/** Returns the active passive scope if connected and non-aborted; never prompts or opens Nimi Center. */
export function getPassiveNimiScope(): NimiAppScope | null {
  if (activeScope && !activeScope.signal.aborted) return activeScope;
  const shell = attachedShell ?? (typeof document !== 'undefined' ? getNimiShell() : null);
  const scope = shell?.scope ?? null;
  if (scope && !scope.signal.aborted) return scope;
  return null;
}

function emitState(next: NimiSessionState): void {
  sessionState = next;
  for (const listener of sessionListeners) {
    try {
      listener(sessionState);
    } catch {
      // Ignore subscriber errors.
    }
  }
}

function notifyCleared(reason: string): void {
  abortAllActiveNimiOperations(reason);
  for (const listener of clearListeners) {
    try {
      listener(reason);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function toSlotSummary(state: NimiShellSlotState | null | undefined): NimiSlotSummary | null {
  if (!state) return null;
  return {
    modelName: state.modelName,
    source: state.source,
    posture: state.posture,
    ready: isNimiSlotReady(state),
  };
}

function readTutorSlot(shell: NimiShellElement | null): NimiSlotSummary | null {
  if (!shell || typeof shell.getSlotState !== 'function') return null;
  return toSlotSummary(shell.getSlotState(TUTOR_SLOT_ID));
}

export function isTutorSlotReady(shell?: NimiShellElement | null): boolean {
  const target = shell ?? attachedShell ?? (typeof document !== 'undefined' ? getNimiShell() : null);
  if (!target || typeof target.getSlotState !== 'function') return false;
  return isNimiSlotReady(target.getSlotState(TUTOR_SLOT_ID));
}

function isExplicitScopeClear(detail: {
  readonly retained?: boolean;
  readonly reason?: NimiScopeChangeReason;
}): boolean {
  if (detail.reason === 'signed-out' || detail.reason === 'revoked') {
    return true;
  }
  if (detail.retained === true || detail.reason === 'transient-disconnect') {
    return false;
  }
  if (
    detail.retained === false ||
    detail.reason === 'manual-disconnect' ||
    detail.reason === 'session-changed'
  ) {
    return true;
  }
  return false;
}

function resolveAccountLabel(snapshot: NimiAppSessionSnapshot | undefined): string | null {
  if (!snapshot) return null;
  if (snapshot.identity.status === 'signed-in') {
    return snapshot.identity.user?.displayName ?? snapshot.identity.user?.handle ?? 'Nimi PC';
  }
  return null;
}

function syncFromShell(shell: NimiShellElement): void {
  const scope = shell.scope && !shell.scope.signal.aborted ? shell.scope : null;
  const nextViewKey = scope?.viewKey ?? null;
  const prevViewKey = activeViewKey;

  if (prevViewKey !== null && prevViewKey !== nextViewKey) {
    notifyCleared(nextViewKey ? 'Nimi account switched' : 'Nimi session cleared');
  }

  activeScope = scope;
  activeViewKey = nextViewKey;
  emitState({
    nimiMode: isNimiRuntimeBuild(),
    connected: Boolean(scope),
    viewKey: nextViewKey,
    accountLabel: scope ? (resolveAccountLabel(shell.snapshot) ?? 'Nimi PC') : null,
    tutorSlot: readTutorSlot(shell),
  });
}

export function attachNimiShell(shell: NimiShellElement): void {
  if (attachedShell === shell) return;
  attachedShell = shell;
  syncFromShell(shell);

  shell.addEventListener('nimi:slot-change', event => {
    const slotState =
      event.detail?.slotId === TUTOR_SLOT_ID && event.detail.slot
        ? event.detail.slot
        : typeof shell.getSlotState === 'function'
          ? shell.getSlotState(TUTOR_SLOT_ID)
          : null;
    emitState({ ...sessionState, tutorSlot: toSlotSummary(slotState) });
  });

  shell.addEventListener('nimi:scope-change', event => {
    const detail = (event.detail ?? {}) as {
      readonly scope?: NimiAppScope | null;
      readonly viewKey?: string | null;
      readonly retained?: boolean;
      readonly reason?: NimiScopeChangeReason;
    };
    const nextScope = detail.scope ?? null;
    const prevViewKey = activeViewKey;
    if (!nextScope || nextScope.signal.aborted) {
      activeScope = null;
      const shouldClear = isExplicitScopeClear(detail);
      if (shouldClear) {
        activeViewKey = null;
        notifyCleared(
          detail.reason === 'revoked'
            ? 'Nimi session revoked'
            : detail.reason === 'signed-out'
              ? 'Nimi session signed out'
              : 'Nimi session disconnected',
        );
      } else {
        if (detail.viewKey !== undefined && detail.viewKey !== null) {
          activeViewKey = detail.viewKey;
        }
        abortAllActiveNimiOperations('Nimi session transiently disconnected');
      }
      emitState({
        nimiMode: isNimiRuntimeBuild(),
        connected: false,
        viewKey: activeViewKey,
        accountLabel: shouldClear ? null : resolveAccountLabel(shell.snapshot),
        tutorSlot: readTutorSlot(shell),
      });
      return;
    }
    if (prevViewKey !== null && prevViewKey !== nextScope.viewKey) {
      notifyCleared('Nimi account switched');
    }
    activeScope = nextScope;
    activeViewKey = nextScope.viewKey;
    emitState({
      nimiMode: isNimiRuntimeBuild(),
      connected: true,
      viewKey: nextScope.viewKey,
      accountLabel: resolveAccountLabel(shell.snapshot) ?? 'Nimi PC',
      tutorSlot: readTutorSlot(shell),
    });
  });

  shell.addEventListener('nimi:revoked', () => {
    activeScope = null;
    activeViewKey = null;
    notifyCleared('Nimi session revoked');
    emitState({
      nimiMode: isNimiRuntimeBuild(),
      connected: false,
      viewKey: null,
      accountLabel: null,
      tutorSlot: readTutorSlot(shell),
    });
  });

  shell.addEventListener('nimi:state-change', event => {
    const snapshot = event.detail.snapshot;
    if (snapshot.pendingRevocation || (snapshot.identity.status === 'signed-out' && activeViewKey !== null)) {
      activeScope = null;
      activeViewKey = null;
      notifyCleared('Nimi session signed out or revoked');
      emitState({
        nimiMode: isNimiRuntimeBuild(),
        connected: false,
        viewKey: null,
        accountLabel: null,
        tutorSlot: readTutorSlot(shell),
      });
    }
  });

  shell.addEventListener('nimi:disconnected', event => {
    activeScope = null;
    if (event.detail.manual && !event.detail.retained) {
      activeViewKey = null;
      notifyCleared('Nimi PC disconnected');
    } else {
      abortAllActiveNimiOperations('Nimi PC disconnected');
    }
    emitState({
      nimiMode: isNimiRuntimeBuild(),
      connected: false,
      viewKey: activeViewKey,
      accountLabel: null,
      tutorSlot: readTutorSlot(shell),
    });
  });
}

/**
 * Passive startup hook: attaches to `<nimi-shell>` when present without ever
 * triggering sign-in, opening Nimi Center, or delaying initial WebGL plotting.
 */
export function initNimiLifecycle(): void {
  if (initialized) return;
  initialized = true;
  const nimiMode = isNimiRuntimeBuild();
  emitState({ ...sessionState, nimiMode });
  if (!nimiMode || typeof document === 'undefined') return;

  const existing = getNimiShell();
  if (existing) {
    attachNimiShell(existing);
    return;
  }

  void waitForNimiShell({ timeoutMs: 15_000 })
    .then(shell => attachNimiShell(shell))
    .catch(() => {
      // Guest-preview remains fully usable even if shell element is absent.
    });
}

/** Reset internal singleton state between isolated unit tests (preserving module-level cleanup listeners). */
export function resetNimiLifecycleForTests(): void {
  abortAllActiveNimiOperations('test-reset');
  initialized = false;
  attachedShell = null;
  activeScope = null;
  activeViewKey = null;
  customRequireRuntime = null;
  sessionListeners.clear();
  sessionState = {
    nimiMode: false,
    connected: false,
    viewKey: null,
    accountLabel: null,
    tutorSlot: null,
  };
}
