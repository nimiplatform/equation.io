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
let activeIdentityViewKey: string | null = null;
let signedOutHandled = false;
let revokedHandled = false;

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

function getCurrentNimiShell(): NimiShellElement | null {
  return attachedShell ?? (typeof document !== 'undefined' ? getNimiShell() : null);
}

export function isNimiSessionRevoked(): boolean {
  const shell = getCurrentNimiShell();
  return revokedHandled || Boolean(shell?.snapshot?.revoked);
}

/** Returns the active passive scope if connected and non-aborted; never prompts or opens Nimi Center. */
export function getPassiveNimiScope(): NimiAppScope | null {
  if (isNimiSessionRevoked()) return null;
  const shell = getCurrentNimiShell();
  if (activeScope && !activeScope.signal.aborted) {
    if (shell?.snapshot && shell.snapshot.view?.scope !== activeScope) return null;
    return activeScope;
  }
  const scope = shell?.snapshot?.view?.scope ?? null;
  if (scope && !scope.signal.aborted) return scope;
  return null;
}

function readIdentityViewKey(snapshot: NimiAppSessionSnapshot | undefined): string | null {
  if (!snapshot || snapshot.identity.status !== 'signed-in') return null;
  const viewKey: unknown = snapshot.identity.viewKey;
  return typeof viewKey === 'string' && viewKey.length > 0 ? viewKey : null;
}

export function resolveStableViewKey(
  shell: Pick<NimiShellElement, 'snapshot'> | null | undefined,
  scope: NimiAppScope | null | undefined,
  explicitViewKey?: string | null,
): string | null {
  if (shell?.snapshot?.revoked) return null;
  const view = shell?.snapshot?.view ?? null;
  if (scope && view?.scope !== scope) return null;
  if (explicitViewKey !== undefined) return explicitViewKey || null;
  return view?.viewKey || null;
}

/** Resolves the canonical viewKey for an active `NimiAppScope` using the attached shell snapshot. */
export function resolveScopeViewKey(scope: NimiAppScope): string | null {
  if (isNimiSessionRevoked() || scope.signal.aborted) return null;
  return resolveStableViewKey(getCurrentNimiShell(), scope);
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

function clearRevokedSession(): void {
  const alreadyRevoked =
    revokedHandled &&
    activeScope === null &&
    activeViewKey === null &&
    activeIdentityViewKey === null &&
    !sessionState.connected &&
    sessionState.accountLabel === null &&
    sessionState.tutorSlot === null;
  activeScope = null;
  activeViewKey = null;
  activeIdentityViewKey = null;
  revokedHandled = true;
  if (alreadyRevoked) {
    abortAllActiveNimiOperations('Nimi session revoked');
    return;
  }
  notifyCleared('Nimi session revoked');
  emitState({
    nimiMode: isNimiRuntimeBuild(),
    connected: false,
    viewKey: null,
    accountLabel: null,
    tutorSlot: null,
  });
}

function syncFromShell(shell: NimiShellElement): void {
  if (shell.snapshot.revoked) {
    clearRevokedSession();
    return;
  }
  revokedHandled = false;
  const current = shell.snapshot.view?.scope;
  const scope = current && !current.signal.aborted ? current : null;
  const nextViewKey = resolveStableViewKey(shell, scope);
  const nextIdentityViewKey = readIdentityViewKey(shell.snapshot);
  const prevViewKey = activeViewKey;
  const prevIdentityViewKey = activeIdentityViewKey;

  if (
    (prevViewKey !== null && nextViewKey !== null && prevViewKey !== nextViewKey) ||
    (prevIdentityViewKey !== null && nextIdentityViewKey !== null && prevIdentityViewKey !== nextIdentityViewKey)
  ) {
    notifyCleared('Nimi account switched');
  }

  activeScope = scope;
  activeViewKey = nextViewKey;
  activeIdentityViewKey = nextIdentityViewKey;
  if (scope !== null || nextIdentityViewKey !== null) {
    signedOutHandled = false;
  }
  emitState({
    nimiMode: isNimiRuntimeBuild(),
    connected: Boolean(scope),
    viewKey: nextViewKey,
    accountLabel: scope
      ? (resolveAccountLabel(shell.snapshot) ?? 'Nimi PC')
      : nextViewKey
        ? resolveAccountLabel(shell.snapshot)
        : null,
    tutorSlot: readTutorSlot(shell),
  });
}

export function attachNimiShell(shell: NimiShellElement): void {
  if (attachedShell === shell) return;
  attachedShell = shell;
  if (shell.snapshot) syncFromShell(shell);
  shell.addEventListener('nimi:ready', () => syncFromShell(shell));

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
    if (shell.snapshot?.revoked || detail.reason === 'revoked') {
      clearRevokedSession();
      return;
    }
    revokedHandled = false;
    const nextScope = detail.scope ?? null;
    const prevViewKey = activeViewKey;
    const prevIdentityViewKey = activeIdentityViewKey;
    const snapshotIdentityViewKey = readIdentityViewKey(shell.snapshot);

    if (!nextScope || nextScope.signal.aborted) {
      activeScope = null;
      const nextViewKey = resolveStableViewKey(shell, null, detail.viewKey);
      const switchedViewKey = prevViewKey !== null && nextViewKey !== null && nextViewKey !== prevViewKey;
      const switchedIdentity =
        prevIdentityViewKey !== null &&
        snapshotIdentityViewKey !== null &&
        snapshotIdentityViewKey !== prevIdentityViewKey;
      const switchedAccount = switchedViewKey || switchedIdentity;
      const shouldClear = isExplicitScopeClear(detail) || switchedAccount;
      if (shouldClear) {
        activeViewKey = switchedAccount && detail.retained === true ? nextViewKey : null;
        if (detail.reason === 'signed-out') {
          activeIdentityViewKey = null;
          signedOutHandled = true;
        } else if (switchedIdentity) {
          activeIdentityViewKey = snapshotIdentityViewKey;
        }
        notifyCleared(
          switchedAccount
            ? 'Nimi account switched'
            : detail.reason === 'signed-out'
              ? 'Nimi session signed out'
              : 'Nimi session disconnected',
        );
      } else {
        if (nextViewKey !== null) {
          activeViewKey = nextViewKey;
        }
        if (snapshotIdentityViewKey !== null) {
          activeIdentityViewKey = snapshotIdentityViewKey;
        }
        abortAllActiveNimiOperations('Nimi session transiently disconnected');
      }
      const clearedSlot = detail.reason === 'signed-out';
      emitState({
        nimiMode: isNimiRuntimeBuild(),
        connected: false,
        viewKey: activeViewKey,
        accountLabel: shouldClear && activeViewKey === null ? null : resolveAccountLabel(shell.snapshot),
        tutorSlot: clearedSlot ? null : readTutorSlot(shell),
      });
      return;
    }

    const nextViewKey = resolveStableViewKey(shell, nextScope, detail.viewKey);
    const switchedViewKey = prevViewKey !== null && nextViewKey !== null && prevViewKey !== nextViewKey;
    const switchedIdentity =
      prevIdentityViewKey !== null &&
      snapshotIdentityViewKey !== null &&
      snapshotIdentityViewKey !== prevIdentityViewKey;
    if (switchedViewKey || switchedIdentity) {
      notifyCleared('Nimi account switched');
    }
    activeScope = nextScope;
    activeViewKey = nextViewKey;
    if (snapshotIdentityViewKey !== null) {
      activeIdentityViewKey = snapshotIdentityViewKey;
    }
    signedOutHandled = false;
    emitState({
      nimiMode: isNimiRuntimeBuild(),
      connected: true,
      viewKey: nextViewKey,
      accountLabel: resolveAccountLabel(shell.snapshot) ?? 'Nimi PC',
      tutorSlot: readTutorSlot(shell),
    });
  });

  shell.addEventListener('nimi:revoked', clearRevokedSession);

  shell.addEventListener('nimi:state-change', event => {
    const snapshot = event.detail.snapshot;
    if (snapshot.revoked) {
      clearRevokedSession();
      return;
    }
    revokedHandled = false;
    const isExplicitSignedOut =
      snapshot.runtime.status === 'disconnected' && snapshot.runtime.reason === 'signed-out';
    if (snapshot.identity.status === 'signed-out' || isExplicitSignedOut) {
      const hadSessionState =
        activeScope !== null ||
        activeViewKey !== null ||
        activeIdentityViewKey !== null ||
        sessionState.connected ||
        sessionState.accountLabel !== null;
      if (hadSessionState || (isExplicitSignedOut && !signedOutHandled)) {
        activeScope = null;
        activeViewKey = null;
        activeIdentityViewKey = null;
        signedOutHandled = true;
        notifyCleared('Nimi session signed out');
        emitState({
          nimiMode: isNimiRuntimeBuild(),
          connected: false,
          viewKey: null,
          accountLabel: null,
          tutorSlot: null,
        });
      }
      return;
    }
    if (snapshot.identity.status === 'signed-in') {
      signedOutHandled = false;
      const snapshotViewKey = snapshot.view?.viewKey ?? null;
      const nextIdentityViewKey = readIdentityViewKey(snapshot);
      const viewKeySwitched = activeViewKey !== null && snapshotViewKey !== null && snapshotViewKey !== activeViewKey;
      const identitySwitched =
        activeIdentityViewKey !== null &&
        nextIdentityViewKey !== null &&
        nextIdentityViewKey !== activeIdentityViewKey;
      const current = snapshot.view?.scope;
      const nextScope = current && !current.signal.aborted ? current : null;
      const switchedAccount = viewKeySwitched || identitySwitched;
      if (switchedAccount || nextScope !== activeScope) {
        if (switchedAccount) {
          notifyCleared('Nimi account switched');
        } else if (activeScope) {
          abortAllActiveNimiOperations('Nimi session transiently disconnected');
        }
        activeScope = nextScope;
        activeViewKey = switchedAccount ? snapshotViewKey : (snapshotViewKey ?? activeViewKey);
        activeIdentityViewKey = nextIdentityViewKey;
        emitState({
          nimiMode: isNimiRuntimeBuild(),
          connected: Boolean(activeScope),
          viewKey: activeViewKey,
          accountLabel: resolveAccountLabel(snapshot),
          tutorSlot: readTutorSlot(shell),
        });
        return;
      }
      if (activeIdentityViewKey === null && nextIdentityViewKey !== null) {
        activeIdentityViewKey = nextIdentityViewKey;
      }
    }
  });

  shell.addEventListener('nimi:disconnected', event => {
    activeScope = null;
    if (event.detail.retained === false) {
      const hadSession = activeViewKey !== null || sessionState.connected || sessionState.accountLabel !== null;
      activeViewKey = null;
      if (hadSession) {
        notifyCleared('Nimi PC disconnected');
      } else {
        abortAllActiveNimiOperations('Nimi PC disconnected');
      }
    } else {
      abortAllActiveNimiOperations('Nimi PC disconnected');
    }
    emitState({
      nimiMode: isNimiRuntimeBuild(),
      connected: false,
      viewKey: activeViewKey,
      accountLabel: event.detail.retained === false ? null : resolveAccountLabel(shell.snapshot),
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
  activeIdentityViewKey = null;
  signedOutHandled = false;
  revokedHandled = false;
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
