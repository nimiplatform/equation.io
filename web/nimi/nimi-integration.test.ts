import type {
  NimiAppScope,
  NimiAppSessionSnapshot,
  NimiRequireRuntimeResult,
  NimiShellElement,
  NimiShellSlotState,
} from '@nimiplatform/app-shell';
import type { NimiLocalAppTextTurnEvent } from '@nimiplatform/sdk/app';
import type { NimiJsonValue } from '@nimiplatform/sdk/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildEquationCard, initNimiPanels, type EquationEditorBridge } from './panels.ts';
import {
  attachNimiShell,
  getNimiSessionState,
  getPassiveNimiScope,
  initNimiLifecycle,
  isNimiSessionRevoked,
  isNimiSlotReady,
  isTutorSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  onNimiSessionCleared,
  resetNimiLifecycleForTests,
  resolveScopeViewKey,
  resolveStableViewKey,
  setRequireRuntimeOverride,
  TUTOR_SLOT_ID,
} from './runtime.ts';
import { extractAndValidateEquations, serializeGraphContext, streamTutorTurn } from './tutor-client.ts';
import {
  clearWorksheetCache,
  connectAndListWorksheets,
  deleteWorksheetFromNimiPc,
  getCachedWorksheets,
  listWorksheetsPassive,
  loadWorksheetFromNimiPc,
  saveWorksheetToNimiPc,
} from './worksheets.ts';

class MemoryStorage {
  private readonly store = new Map<string, string>();
  get length(): number {
    return this.store.size;
  }
  clear(): void {
    this.store.clear();
  }
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.store.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
}

function makeFakeJsonStorage(notFoundErrorFactory?: (relativePath: string) => Error) {
  const docs = new Map<string, NimiJsonValue>();
  return {
    docs,
    readJson: vi.fn(async (relativePath: string) => {
      if (!docs.has(relativePath)) {
        if (notFoundErrorFactory) throw notFoundErrorFactory(relativePath);
        const err = new Error(`Not found: ${relativePath}`) as Error & { reasonCode?: string };
        err.reasonCode = 'APP_STORAGE_ENTRY_NOT_FOUND';
        throw err;
      }
      const value = structuredClone(docs.get(relativePath)!);
      const sizeBytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
      return { value, sizeBytes };
    }),
    writeJson: vi.fn(async (relativePath: string, value: NimiJsonValue) => {
      const cloned = structuredClone(value);
      docs.set(relativePath, cloned);
      const sizeBytes = new TextEncoder().encode(JSON.stringify(cloned)).byteLength;
      return { value: cloned, sizeBytes };
    }),
    removeJson: vi.fn(async (relativePath: string) => {
      const removed = docs.delete(relativePath);
      return { removed };
    }),
  };
}

interface FakeShellOptions {
  readonly slot?: NimiShellSlotState | null;
  readonly carrier?: 'desktop' | 'hosted-web';
  readonly identityViewKey?: string;
  readonly hostedViewKey?: string | null;
  readonly user?: { readonly displayName: string; readonly handle: string; readonly accountId?: string };
}

function makeSignedInSnapshot(options: {
  readonly identityViewKey: string;
  readonly user?: { readonly displayName: string; readonly handle: string; readonly accountId?: string };
  readonly scope: NimiAppScope | null;
  readonly runtimeStatus?: 'connected' | 'disconnected' | 'recovering';
  readonly runtimeReason?: 'manual-disconnect' | 'signed-out';
  readonly hostedViewKey?: string | null;
  readonly revoked?: boolean;
}): NimiAppSessionSnapshot {
  const user = options.user ?? { displayName: 'Ada Lovelace', handle: 'ada', accountId: 'acc-1' };
  const runtime: NimiAppSessionSnapshot['runtime'] =
    options.scope && (options.runtimeStatus ?? 'connected') === 'connected'
      ? { status: 'connected', scope: options.scope }
      : options.runtimeStatus === 'recovering'
        ? { status: 'recovering' }
        : {
            status: 'disconnected',
            ...(options.runtimeReason ? { reason: options.runtimeReason } : {}),
          };

  return {
    identity: {
      status: 'signed-in',
      user,
      viewKey: options.identityViewKey,
      signal: new AbortController().signal,
    },
    runtime,
    busy: 'none',
    issue: null,
    revoked: options.revoked ?? false,
    pendingRevocation: false,
    webView: null,
    view: options.hostedViewKey || options.scope
      ? { viewKey: options.hostedViewKey ?? options.scope!.viewKey, scope: options.scope }
      : null,
  };
}

function makeSignedOutSnapshot(options?: {
  readonly explicitReason?: boolean;
  readonly revoked?: boolean;
}): NimiAppSessionSnapshot {
  return {
    identity: { status: 'signed-out' },
    runtime: {
      status: 'disconnected',
      ...(options?.explicitReason ? { reason: 'signed-out' as const } : {}),
    },
    busy: 'none',
    issue: null,
    revoked: options?.revoked ?? false,
    pendingRevocation: false,
    view: null,
    webView: null,
  };
}

function makeFakeShell(
  initialScope: NimiAppScope | null = null,
  initialSlotOrOptions?: NimiShellSlotState | null | FakeShellOptions,
) {
  const options: FakeShellOptions =
    initialSlotOrOptions !== undefined &&
    initialSlotOrOptions !== null &&
    !('slotId' in initialSlotOrOptions)
      ? initialSlotOrOptions
      : { slot: initialSlotOrOptions as NimiShellSlotState | null | undefined };

  const listeners = new Map<string, Set<(event: Event) => void>>();
  let currentScope = initialScope;
  let currentSlot: NimiShellSlotState | null =
    options.slot !== undefined
      ? options.slot
      : {
          slotId: TUTOR_SLOT_ID,
          capabilityContract: 'text.generate',
          label: 'AI Math & Graphing Tutor',
          modelName: 'test-math-llm',
          source: 'cloud',
          posture: 'cloud-configured',
          ready: true,
        };

  const initialHostedViewKey =
    options.hostedViewKey !== undefined
      ? options.hostedViewKey
      : options.carrier === 'hosted-web' && initialScope
        ? 'web-1-1'
        : null;

  let currentSnapshot: NimiAppSessionSnapshot = initialScope
    ? makeSignedInSnapshot({
        identityViewKey: options.identityViewKey ?? 'identity-1',
        user: options.user,
        scope: initialScope,
        hostedViewKey: initialHostedViewKey,
      })
    : makeSignedOutSnapshot();

  const shell = {
    get scope() {
      return currentScope;
    },
    set scope(next: NimiAppScope | null) {
      currentScope = next;
    },
    get snapshot() {
      return currentSnapshot;
    },
    set snapshot(next: NimiAppSessionSnapshot) {
      currentSnapshot = next;
    },
    setSlotState(next: NimiShellSlotState | null) {
      currentSlot = next;
    },
    getSlotState: vi.fn((slotId: string) => (slotId === TUTOR_SLOT_ID ? currentSlot : null)),
    addEventListener(type: string, listener: (event: Event) => void) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(listener);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
    emit(type: string, detail: unknown) {
      for (const listener of listeners.get(type) ?? []) {
        listener({ type, detail } as unknown as Event);
      }
    },
  };
  return shell;
}

function makeFakeScope(
  viewKey: string,
  options?: {
    streamTurn?: (input: unknown) => Promise<AsyncIterable<NimiLocalAppTextTurnEvent> & { cancel: () => Promise<void> }>;
    storage?: ReturnType<typeof makeFakeJsonStorage>;
  },
) {
  const controller = new AbortController();
  const storage = options?.storage ?? makeFakeJsonStorage();
  const streamTurn =
    options?.streamTurn ??
    vi.fn(async () => ({
      cancel: vi.fn(async () => undefined),
      async *[Symbol.asyncIterator](): AsyncGenerator<NimiLocalAppTextTurnEvent> {
        yield { type: 'delta', text: '```equation\nb = clamp(0.2, 0, 1)\ny = exp(-b x) cos(3 x)\n```', traceId: 'tr-1' } as NimiLocalAppTextTurnEvent;
        yield { type: 'completed', finishReason: 'stop', traceId: 'tr-1' } as NimiLocalAppTextTurnEvent;
      },
    }));

  const scope = {
    viewKey,
    signal: controller.signal,
    client: {
      ai: {
        text: {
          streamTurn,
        },
      },
      storage,
    },
  } as unknown as NimiAppScope;

  return { scope, controller, storage, streamTurn };
}

beforeEach(() => {
  vi.stubGlobal('localStorage', new MemoryStorage());
  resetNimiLifecycleForTests();
  clearWorksheetCache();
});

afterEach(() => {
  resetNimiLifecycleForTests();
  clearWorksheetCache();
  vi.unstubAllGlobals();
});

describe('Nimi passive startup & slot readiness', () => {
  it('never calls requireNimiRuntime during passive startup or passive worksheet listing', async () => {
    const requireSpy = vi.fn<() => Promise<NimiRequireRuntimeResult>>();
    setRequireRuntimeOverride(requireSpy);

    initNimiLifecycle();
    const passive = await listWorksheetsPassive();

    expect(requireSpy).not.toHaveBeenCalled();
    expect(passive).toEqual({ connected: false, viewKey: null, items: [] });
    expect(getNimiSessionState().connected).toBe(false);
  });

  it('tracks tutor slot readiness via official isNimiSlotReady helper', () => {
    const { scope } = makeFakeScope('acct-slot');
    const shell = makeFakeShell(scope, {
      slotId: TUTOR_SLOT_ID,
      capabilityContract: 'text.generate',
      label: 'AI Math & Graphing Tutor',
      modelName: '',
      source: 'unset',
      posture: 'unconfigured',
      ready: false,
    });
    attachNimiShell(shell as unknown as NimiShellElement);

    expect(isTutorSlotReady()).toBe(false);
    expect(getNimiSessionState().tutorSlot?.ready).toBe(false);

    const readySlot: NimiShellSlotState = {
      slotId: TUTOR_SLOT_ID,
      capabilityContract: 'text.generate',
      label: 'AI Math & Graphing Tutor',
      modelName: 'qwen-math',
      source: 'local',
      posture: 'local-configured',
      ready: true,
    };
    shell.setSlotState(readySlot);
    shell.emit('nimi:slot-change', { slotId: TUTOR_SLOT_ID, slot: readySlot });

    expect(isNimiSlotReady(readySlot)).toBe(true);
    expect(isTutorSlotReady()).toBe(true);
    expect(getNimiSessionState().tutorSlot).toMatchObject({
      modelName: 'qwen-math',
      posture: 'local-configured',
      ready: true,
    });
  });
});

describe('Nimi AI Math Tutor (tutor slot)', () => {
  it('returns blocked cleanly without throwing when disconnected', async () => {
    const requireSpy = vi.fn(async () => ({
      ok: false as const,
      reason: 'disconnected' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
      slotId: TUTOR_SLOT_ID,
    }));
    setRequireRuntimeOverride(requireSpy);

    const deltas: string[] = [];
    const result = await streamTutorTurn({
      mode: 'nl-to-eq',
      prompt: 'Plot a damped harmonic oscillator',
      onDelta: d => deltas.push(d),
    });

    expect(requireSpy).toHaveBeenCalledWith({
      feature: 'AI Math Tutor (Describe to Equation)',
      action: 'ai',
      slotId: TUTOR_SLOT_ID,
    });
    expect(result).toEqual({ ok: false, blocked: true, reason: 'disconnected' });
    expect(deltas).toEqual([]);
  });

  it('streams equations through scope.client.ai.text.streamTurn and validates rows with Equation.io compiler', async () => {
    const { scope, streamTurn } = makeFakeScope('acct-1');
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

    const chunks: string[] = [];
    const result = await streamTutorTurn({
      mode: 'nl-to-eq',
      prompt: 'Plot a damped harmonic oscillator with damping slider',
      onDelta: delta => chunks.push(delta),
    });

    expect(streamTurn).toHaveBeenCalledTimes(1);
    const callArg = (streamTurn as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      selection: { slotId: string };
      messages: Array<{ role: string; text: string }>;
    };
    expect(callArg.selection).toEqual({ slotId: TUTOR_SLOT_ID });
    expect(callArg.messages[0].role).toBe('system');
    expect(callArg.messages[1].text).toContain('damped harmonic oscillator');

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(chunks.join('')).toBe(result.text);
      expect(result.equationBlocks).toHaveLength(1);
      expect(result.equationBlocks[0].rows).toEqual(['b = clamp(0.2, 0, 1)', 'y = exp(-b x) cos(3 x)']);
      expect(result.equationBlocks[0].validCount).toBe(2);
      expect(result.equationBlocks[0].errors).toEqual([]);
    }
  });

  it('flags invalid Equation.io syntax (such as assigning reserved t) during block validation', () => {
    const blocks = extractAndValidateEquations([
      'Here is a graph:',
      '```equation',
      't = 3',
      'y = sin(x)',
      '```',
    ].join('\n'));

    expect(blocks).toHaveLength(1);
    expect(blocks[0].validCount).toBe(1);
    expect(blocks[0].errors).toHaveLength(1);
    expect(blocks[0].errors[0].row).toBe('t = 3');
    expect(blocks[0].errors[0].error).toMatch(/reserved/i);
  });

  it('serializes live plotted rows, readouts, and compiler errors for Explain Graph mode', async () => {
    const { scope, streamTurn } = makeFakeScope('acct-1');
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

    const context = {
      mode: '2d' as const,
      rows: [
        { text: 'a = 2', kind: 'const' },
        { text: 'y = sin(a x)', kind: 'explicit', info: 'period = π' },
        { text: 't = 5', error: 't is reserved for time' },
      ],
    };

    const summary = serializeGraphContext(context);
    expect(summary).toContain('Current canvas mode: 2D (3 rows)');
    expect(summary).toContain('ERROR: t is reserved for time');

    const res = await streamTutorTurn({
      mode: 'explain',
      prompt: '',
      graph: context,
      onDelta: () => {},
    });
    expect(res.ok).toBe(true);
    const sent = (streamTurn as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      messages: Array<{ role: string; text: string }>;
    };
    expect(sent.messages[1].text).toContain('y = sin(a x)');
    expect(sent.messages[1].text).toContain('ERROR: t is reserved for time');
  });

  it('cancels an in-flight stream cleanly when caller aborts', async () => {
    const cancelSpy = vi.fn(async () => undefined);
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>(resolve => {
      releaseSecondChunk = resolve;
    });

    const { scope } = makeFakeScope('acct-1', {
      streamTurn: async () => ({
        cancel: cancelSpy,
        async *[Symbol.asyncIterator](): AsyncGenerator<NimiLocalAppTextTurnEvent> {
          yield { type: 'delta', text: 'Partial explanation...', traceId: 'tr-cancel' } as NimiLocalAppTextTurnEvent;
          await secondChunkGate;
          yield { type: 'completed', finishReason: 'stop', traceId: 'tr-cancel' } as NimiLocalAppTextTurnEvent;
        },
      }),
    });
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

    const callerAbort = new AbortController();
    const promise = streamTutorTurn({
      mode: 'explain',
      prompt: 'Explain y = x^2',
      signal: callerAbort.signal,
      onDelta: () => {
        callerAbort.abort('user-clicked-stop');
        releaseSecondChunk();
      },
    });

    const result = await promise;
    expect(cancelSpy).toHaveBeenCalled();
    expect(result).toEqual({
      ok: false,
      cancelled: true,
      partialText: 'Partial explanation...',
    });
  });

  it('aborts active AI stream immediately on nimi:revoked', async () => {
    const cancelSpy = vi.fn(async () => undefined);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });

    const { scope } = makeFakeScope('acct-1', {
      streamTurn: async () => ({
        cancel: cancelSpy,
        async *[Symbol.asyncIterator](): AsyncGenerator<NimiLocalAppTextTurnEvent> {
          yield { type: 'delta', text: 'Starting...', traceId: 'tr-rev' } as NimiLocalAppTextTurnEvent;
          await gate;
          yield { type: 'completed', finishReason: 'stop', traceId: 'tr-rev' } as NimiLocalAppTextTurnEvent;
        },
      }),
    });

    const shell = makeFakeShell(scope);
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

    const clearedSpy = vi.fn();
    const unsub = onNimiSessionCleared(clearedSpy);

    const promise = streamTutorTurn({
      mode: 'nl-to-eq',
      prompt: 'Plot a circle',
      onDelta: () => {
        shell.scope = null;
        shell.emit('nimi:revoked', {});
        release();
      },
    });

    const result = await promise;
    unsub();

    expect(cancelSpy).toHaveBeenCalled();
    expect(clearedSpy).toHaveBeenCalledWith('Nimi session revoked');
    expect(result).toEqual({ ok: false, cancelled: true, partialText: 'Starting...' });
    expect(getNimiSessionState().connected).toBe(false);
  });
});

describe('Nimi PC Saved Worksheets, Storage Errors & Scope Lifecycle', () => {
  it('saves, lists, loads, updates, and deletes worksheets through scope.client.storage', async () => {
    const storage = makeFakeJsonStorage();
    const { scope } = makeFakeScope('acct-a', { storage });
    const shell = makeFakeShell(scope);
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

    const saved = await saveWorksheetToNimiPc({
      title: 'Damped Harmonic Oscillator',
      rows: ['# Oscillator', 'b = clamp(0.15, 0, 1)', 'y = exp(-b x) cos(3 x)'],
      mode: '2d',
    });
    expect(saved.status).toBe('saved');
    if (saved.status !== 'saved') return;

    const listed = await connectAndListWorksheets();
    expect(listed.status).toBe('connected');
    if (listed.status === 'connected') {
      expect(listed.items).toHaveLength(1);
      expect(listed.items[0].title).toBe('Damped Harmonic Oscillator');
      expect(listed.items[0].rowCount).toBe(3);
      expect(listed.items[0].preview).toBe('b = clamp(0.15, 0, 1)');
    }

    const loaded = await loadWorksheetFromNimiPc(saved.meta.id);
    expect(loaded.status).toBe('loaded');
    if (loaded.status === 'loaded') {
      expect(loaded.worksheet.rows).toEqual(['# Oscillator', 'b = clamp(0.15, 0, 1)', 'y = exp(-b x) cos(3 x)']);
    }

    // Update existing worksheet in-place
    const updated = await saveWorksheetToNimiPc({
      id: saved.meta.id,
      title: 'Damped Oscillator v2',
      rows: ['b = 0.2', 'y = exp(-b x) cos(4 x)'],
      mode: '2d',
    });
    expect(updated.status).toBe('saved');
    expect(getCachedWorksheets()).toHaveLength(1);
    expect(getCachedWorksheets()[0].title).toBe('Damped Oscillator v2');

    const deleted = await deleteWorksheetFromNimiPc(saved.meta.id);
    expect(deleted).toEqual({ status: 'deleted' });
    expect(getCachedWorksheets()).toHaveLength(0);
  });

  it('uses isNimiStorageNotFoundError for carrier not-found codes and rethrows unexpected errors', async () => {
    // 1. Electron hyphenated bridge code ('not-found')
    const electronStorage = makeFakeJsonStorage(path => {
      const err = new Error(`missing ${path}`) as Error & { code?: string };
      err.code = 'not-found';
      return err;
    });
    const { scope: electronScope } = makeFakeScope('acct-el', { storage: electronStorage });
    attachNimiShell(makeFakeShell(electronScope) as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: electronScope }));

    const missingElectron = await loadWorksheetFromNimiPc('nonexistent-id');
    expect(missingElectron).toEqual({ status: 'not-found' });

    // 2. gRPC status code 5 (NOT_FOUND)
    const grpcStorage = makeFakeJsonStorage(path => {
      const err = new Error(`grpc missing ${path}`) as Error & { grpcCode?: number };
      err.grpcCode = 5;
      return err;
    });
    const { scope: grpcScope } = makeFakeScope('acct-grpc', { storage: grpcStorage });
    resetNimiLifecycleForTests();
    attachNimiShell(makeFakeShell(grpcScope) as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: grpcScope }));

    const listedEmpty = await connectAndListWorksheets();
    expect(listedEmpty).toEqual({ status: 'connected', viewKey: 'acct-grpc', items: [] });

    // 3. Non-not-found errors (e.g., plain message containing 'missing' without a storage not-found code) propagate
    const failingStorage = makeFakeJsonStorage(() => new Error('Network error: missing auth header'));
    const { scope: failScope } = makeFakeScope('acct-fail', { storage: failingStorage });
    resetNimiLifecycleForTests();
    attachNimiShell(makeFakeShell(failScope) as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: failScope }));

    await expect(loadWorksheetFromNimiPc('some-id')).rejects.toThrow('Network error: missing auth header');
  });

  it('returns connection-required quietly across storage actions when disconnected and fails closed on write errors', async () => {
    setRequireRuntimeOverride(async () => ({
      ok: false as const,
      reason: 'disconnected' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
    }));

    expect(
      await saveWorksheetToNimiPc({
        title: 'Offline Graph',
        rows: ['y = x^2'],
        mode: '2d',
      }),
    ).toEqual({ status: 'connection-required', reason: 'disconnected' });
    expect(await connectAndListWorksheets()).toEqual({ status: 'connection-required', reason: 'disconnected' });
    expect(await loadWorksheetFromNimiPc('ws-1')).toEqual({ status: 'connection-required', reason: 'disconnected' });
    expect(await deleteWorksheetFromNimiPc('ws-1')).toEqual({ status: 'connection-required', reason: 'disconnected' });

    const failingStorage = makeFakeJsonStorage();
    failingStorage.writeJson.mockRejectedValueOnce(new Error('Nimi PC offline'));
    const { scope } = makeFakeScope('acct-a', { storage: failingStorage });
    attachNimiShell(makeFakeShell(scope) as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

    await expect(
      saveWorksheetToNimiPc({
        title: 'Failed Write',
        rows: ['y = x^2'],
        mode: '2d',
      }),
    ).rejects.toThrow('Nimi PC offline');
  });

  it('resolves canonical viewKeys strictly from snapshot.view without falling back to identity.viewKey or ephemeral scope.viewKey', () => {
    const { scope: scope1 } = makeFakeScope('connection-1');
    const { scope: scope2 } = makeFakeScope('connection-2');
    const hostedShell = makeFakeShell(scope1, {
      carrier: 'hosted-web',
      identityViewKey: 'identity-1',
      hostedViewKey: 'web-1-1',
    });
    const desktopShell = makeFakeShell(scope1, {
      carrier: 'desktop',
      identityViewKey: 'identity-1',
    });

    // Hosted Web: resolves canonical view.viewKey only for matching view.scope
    expect(resolveStableViewKey(hostedShell as unknown as NimiShellElement, scope1)).toBe('web-1-1');
    expect(resolveStableViewKey(hostedShell as unknown as NimiShellElement, scope1, 'web-1-1')).toBe('web-1-1');
    // Unrelated or superseded scope fails closed (null) and never leaks ephemeral scope.viewKey
    expect(resolveStableViewKey(hostedShell as unknown as NimiShellElement, scope2)).toBeNull();
    expect(resolveStableViewKey(null, scope1)).toBeNull();
    // Explicit null clear does not resurrect stale view.viewKey
    expect(resolveStableViewKey(hostedShell as unknown as NimiShellElement, null, null)).toBeNull();

    // Desktop: uses snapshot.view.viewKey for matching scope, NEVER identity.viewKey or mismatched scope.viewKey
    expect(resolveStableViewKey(desktopShell as unknown as NimiShellElement, scope1)).toBe('connection-1');
    expect(resolveStableViewKey(desktopShell as unknown as NimiShellElement, null)).toBe('connection-1');
    expect(resolveStableViewKey(desktopShell as unknown as NimiShellElement, scope2)).toBeNull();

    // Revoked snapshot always fails closed to null
    hostedShell.snapshot = makeSignedInSnapshot({
      identityViewKey: 'identity-1',
      scope: scope1,
      hostedViewKey: 'web-1-1',
      revoked: true,
    });
    expect(resolveStableViewKey(hostedShell as unknown as NimiShellElement, scope1)).toBeNull();
    expect(resolveStableViewKey(hostedShell as unknown as NimiShellElement, scope1, 'web-1-1')).toBeNull();
  });

  it('reads the admitted view on ready when attached before the shell upgrades', () => {
    const target = new EventTarget();
    attachNimiShell(target as NimiShellElement);
    expect(getPassiveNimiScope()).toBeNull();
    const { scope } = makeFakeScope('connection-1');
    const snapshot = makeSignedInSnapshot({ identityViewKey: 'identity-1', hostedViewKey: 'web-1', scope });
    Object.assign(target, { snapshot, scope });
    target.dispatchEvent(new CustomEvent('nimi:ready', { detail: { snapshot } }));
    expect(getNimiSessionState()).toMatchObject({ connected: true, viewKey: 'web-1' });
  });

  it('clears a revoked session at attach and on snapshot updates without treating a missing view as revoked', () => {
    const shell = makeFakeShell();
    const cleared = vi.fn();
    const unsubscribe = onNimiSessionCleared(cleared);
    shell.snapshot = makeSignedInSnapshot({ identityViewKey: 'identity-1', scope: null, revoked: true });
    attachNimiShell(shell as unknown as NimiShellElement);
    expect(cleared).toHaveBeenCalledWith('Nimi session revoked');
    expect(getNimiSessionState().tutorSlot).toBeNull();
    cleared.mockClear();
    const { scope } = makeFakeScope('connection-1');
    shell.snapshot = makeSignedInSnapshot({ identityViewKey: 'identity-1', scope, hostedViewKey: 'web-1' });
    shell.emit('nimi:state-change', { snapshot: shell.snapshot });
    expect(getNimiSessionState()).toMatchObject({ connected: true, viewKey: 'web-1' });
    shell.snapshot = makeSignedInSnapshot({ identityViewKey: 'identity-1', scope: null });
    shell.emit('nimi:state-change', { snapshot: shell.snapshot });
    expect(getNimiSessionState().connected).toBe(false);
    expect(getPassiveNimiScope()).toBeNull();
    expect(cleared).not.toHaveBeenCalled();
    shell.snapshot = { ...shell.snapshot, revoked: true };
    shell.emit('nimi:state-change', { snapshot: shell.snapshot });
    expect(cleared).toHaveBeenCalledWith('Nimi session revoked');
    unsubscribe();
  });

  it('keeps Desktop connected across connection-1 + same-tick identity-1 state-change with zero spurious clear', async () => {
    const storage = makeFakeJsonStorage();
    const { scope: scope1 } = makeFakeScope('connection-1', { storage });
    const shell = makeFakeShell(null, { carrier: 'desktop' });
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scope1 }));

    const clearedSpy = vi.fn();
    const unsub = onNimiSessionCleared(clearedSpy);

    const connectedSnapshot = makeSignedInSnapshot({
      identityViewKey: 'identity-1',
      scope: scope1,
      hostedViewKey: null,
    });
    shell.scope = scope1;
    shell.snapshot = connectedSnapshot;
    // App-shell Desktop connect sequence: nimi:scope-change + same-tick nimi:state-change
    shell.emit('nimi:scope-change', {
      scope: scope1,
      viewKey: 'connection-1',
      retained: false,
      reason: 'connected',
    });
    shell.emit('nimi:state-change', { snapshot: connectedSnapshot });

    expect(clearedSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('connection-1');
    expect(getPassiveNimiScope()).toBe(scope1);

    const saved = await saveWorksheetToNimiPc({
      title: 'Desktop Oscillator',
      rows: ['y = sin(x)'],
      mode: '2d',
    });
    expect(saved.status).toBe('saved');

    // Subsequent benign state-change on the same Desktop identity/connection must not clear
    shell.emit('nimi:state-change', { snapshot: connectedSnapshot });
    unsub();

    expect(clearedSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('connection-1');
    expect(getCachedWorksheets()).toHaveLength(1);
    expect((await listWorksheetsPassive())).toMatchObject({
      connected: true,
      viewKey: 'connection-1',
    });
  });

  it('preserves Hosted Web worksheets & state across web-1-1 + connection-1 -> transient-disconnect -> connection-2 reconnect', async () => {
    const cancelSpy = vi.fn(async () => undefined);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });

    const storageA = makeFakeJsonStorage();
    const { scope: scope1, controller: controller1 } = makeFakeScope('connection-1', {
      storage: storageA,
      streamTurn: async () => ({
        cancel: cancelSpy,
        async *[Symbol.asyncIterator](): AsyncGenerator<NimiLocalAppTextTurnEvent> {
          yield { type: 'delta', text: 'In progress...', traceId: 'tr-trans' } as NimiLocalAppTextTurnEvent;
          await gate;
          yield { type: 'completed', finishReason: 'stop', traceId: 'tr-trans' } as NimiLocalAppTextTurnEvent;
        },
      }),
    });

    const shell = makeFakeShell(null, { carrier: 'hosted-web' });
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scope1 }));

    const clearedSpy = vi.fn();
    const unsub = onNimiSessionCleared(clearedSpy);

    // 1. Hosted Web connect (`web-1-1` + `connection-1` + `identity-1`) + same-tick state-change
    const connectedSnap1 = makeSignedInSnapshot({
      identityViewKey: 'identity-1',
      scope: scope1,
      hostedViewKey: 'web-1-1',
    });
    shell.scope = scope1;
    shell.snapshot = connectedSnap1;
    shell.emit('nimi:scope-change', {
      scope: scope1,
      viewKey: 'web-1-1',
      retained: false,
      reason: 'connected',
    });
    shell.emit('nimi:state-change', { snapshot: connectedSnap1 });

    expect(clearedSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');

    // Save and list worksheets — both must key under canonical `web-1-1`, NOT `connection-1`
    const saved = await saveWorksheetToNimiPc({
      title: 'Transient Test Graph',
      rows: ['y = sin(x)'],
      mode: '2d',
    });
    expect(saved.status).toBe('saved');

    const listedConnected = await connectAndListWorksheets();
    expect(listedConnected).toMatchObject({ status: 'connected', viewKey: 'web-1-1' });
    expect(getCachedWorksheets()).toHaveLength(1);

    // 2. Retained transient disconnect (`web-1-1`, `scope: null`) aborts active AI stream but preserves cache
    const transientSnap = makeSignedInSnapshot({
      identityViewKey: 'identity-1',
      scope: null,
      runtimeStatus: 'recovering',
      hostedViewKey: 'web-1-1',
    });
    const streamPromise = streamTutorTurn({
      mode: 'nl-to-eq',
      prompt: 'Plot a wave',
      onDelta: () => {
        controller1.abort('transient-disconnect');
        shell.scope = null;
        shell.snapshot = transientSnap;
        shell.emit('nimi:disconnected', { manual: false, retained: true });
        shell.emit('nimi:scope-change', {
          scope: null,
          viewKey: 'web-1-1',
          retained: true,
          reason: 'transient-disconnect',
        });
        shell.emit('nimi:state-change', { snapshot: transientSnap });
        release();
      },
    });

    const streamResult = await streamPromise;
    expect(cancelSpy).toHaveBeenCalled();
    expect(streamResult).toEqual({ ok: false, cancelled: true, partialText: 'In progress...' });
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(clearedSpy).not.toHaveBeenCalled();
    expect(getCachedWorksheets()).toHaveLength(1);

    // Passive listing during transient disconnect matches 'web-1-1' === 'web-1-1' and preserves worksheets
    const passiveDuringOutage = await listWorksheetsPassive();
    expect(passiveDuringOutage.connected).toBe(false);
    expect(passiveDuringOutage.viewKey).toBe('web-1-1');
    expect(passiveDuringOutage.items).toHaveLength(1);
    expect(passiveDuringOutage.items[0].title).toBe('Transient Test Graph');

    // 3. Reconnect with a new transport connection (`connection-2`) on the SAME Hosted Web view (`web-1-1`)
    const { scope: scope2 } = makeFakeScope('connection-2', { storage: storageA });
    const reconnectedSnap = makeSignedInSnapshot({
      identityViewKey: 'identity-1',
      scope: scope2,
      hostedViewKey: 'web-1-1',
    });
    shell.scope = scope2;
    shell.snapshot = reconnectedSnap;
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scope2 }));
    shell.emit('nimi:scope-change', {
      scope: scope2,
      viewKey: 'web-1-1',
      retained: true,
      reason: 'connected',
    });
    shell.emit('nimi:state-change', { snapshot: reconnectedSnap });
    unsub();

    expect(clearedSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getPassiveNimiScope()).toBe(scope2);
    expect(getCachedWorksheets()).toHaveLength(1);
    const passiveAfterReconnect = await listWorksheetsPassive();
    expect(passiveAfterReconnect.connected).toBe(true);
    expect(passiveAfterReconnect.viewKey).toBe('web-1-1');
    expect(passiveAfterReconnect.items).toHaveLength(1);
  });

  it('purges private Nimi PC caches and wsTitleInput.value on cross-account switches (web-1-1 -> web-2-1 and identity-1 -> identity-2) while keeping canvas equations', async () => {
    const { body, wsCloseBtn } = stubPanelDom();
    const replaceRows = vi.fn();
    const bridge: EquationEditorBridge = {
      getGraphContext: () => ({ mode: '2d', rows: [{ text: 'y = sin(x) + cos(2x)' }] }),
      getRows: () => ['y = sin(x) + cos(2x)'],
      getMode: () => '2d',
      insertRows: vi.fn(),
      replaceRows,
      showNotice: vi.fn(),
    };

    try {
      initNimiPanels(bridge);
      const wsTitleInput = body.find(el => el.id === 'nimi-worksheet-title')!;

      const storageA = makeFakeJsonStorage();
      const { scope: scopeA } = makeFakeScope('connection-1', { storage: storageA });
      const shell = makeFakeShell(scopeA, {
        carrier: 'hosted-web',
        identityViewKey: 'identity-1',
        hostedViewKey: 'web-1-1',
      });
      attachNimiShell(shell as unknown as NimiShellElement);
      setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeA }));

      wsTitleInput.value = 'Account A Private Graph';
      const saved = await saveWorksheetToNimiPc({
        title: 'Account A Private Graph',
        rows: ['y = sin(x) + cos(2x)'],
        mode: '2d',
      });
      expect(saved.status).toBe('saved');
      expect(getCachedWorksheets()).toHaveLength(1);

      const clearedSpy = vi.fn();
      const unsub = onNimiSessionCleared(clearedSpy);

      // 1. Hosted Web cross-account switch: web-1-1 -> web-2-1 (with identity-1 -> identity-2)
      const storageB = makeFakeJsonStorage();
      const { scope: scopeB } = makeFakeScope('connection-2', { storage: storageB });
      const accountBSnap = makeSignedInSnapshot({
        identityViewKey: 'identity-2',
        user: { displayName: 'Grace Hopper', handle: 'grace', accountId: 'acc-2' },
        scope: scopeB,
        hostedViewKey: 'web-2-1',
      });
      shell.scope = scopeB;
      shell.snapshot = accountBSnap;
      shell.emit('nimi:scope-change', {
        scope: scopeB,
        viewKey: 'web-2-1',
        retained: false,
        reason: 'connected',
      });
      shell.emit('nimi:state-change', { snapshot: accountBSnap });

      expect(clearedSpy).toHaveBeenCalledWith('Nimi account switched');
      expect(getCachedWorksheets()).toEqual([]);
      expect(getNimiSessionState().viewKey).toBe('web-2-1');
      expect(wsTitleInput.value).toBe('');
      // User's canvas equations are never overwritten on account switch
      expect(replaceRows).not.toHaveBeenCalled();

      // Save under Account B, restore title input, then trigger state-change-only identity switch (identity-2 -> identity-3)
      setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeB }));
      wsTitleInput.value = 'Account B Private Graph';
      await saveWorksheetToNimiPc({ title: 'Account B Private Graph', rows: ['y = x^3'], mode: '2d' });
      expect(getCachedWorksheets()).toHaveLength(1);

      clearedSpy.mockClear();
      const accountCSnap = makeSignedInSnapshot({
        identityViewKey: 'identity-3',
        user: { displayName: 'Emmy Noether', handle: 'emmy', accountId: 'acc-3' },
        scope: null,
        runtimeStatus: 'disconnected',
        hostedViewKey: null,
      });
      shell.scope = null;
      shell.snapshot = accountCSnap;
      shell.emit('nimi:state-change', { snapshot: accountCSnap });
      unsub();

      expect(clearedSpy).toHaveBeenCalledWith('Nimi account switched');
      // Never leaks identity-* into active viewKey (Desktop disconnected => null)
      expect(getNimiSessionState().viewKey).toBeNull();
      expect(getNimiSessionState().connected).toBe(false);
      expect(getCachedWorksheets()).toEqual([]);
      expect(wsTitleInput.value).toBe('');
      expect(replaceRows).not.toHaveBeenCalled();
    } finally {
      wsCloseBtn.click();
    }
  });

  it('handles manual-disconnect and revoked followed by nimi:state-change-only explicit signed-out cleanly', async () => {
    const { body, wsCloseBtn } = stubPanelDom();
    const bridge: EquationEditorBridge = {
      getGraphContext: () => ({ mode: '2d', rows: [{ text: 'y = cos(x)' }] }),
      getRows: () => ['y = cos(x)'],
      getMode: () => '2d',
      insertRows: vi.fn(),
      replaceRows: vi.fn(),
      showNotice: vi.fn(),
    };

    try {
      initNimiPanels(bridge);
      const wsTitleInput = body.find(el => el.id === 'nimi-worksheet-title')!;

      const storageA = makeFakeJsonStorage();
      const { scope: scopeA } = makeFakeScope('connection-1', { storage: storageA });
      const shell = makeFakeShell(scopeA, {
        carrier: 'hosted-web',
        identityViewKey: 'identity-1',
        hostedViewKey: 'web-1-1',
      });
      attachNimiShell(shell as unknown as NimiShellElement);
      setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeA }));

      await saveWorksheetToNimiPc({ title: 'Account A Sheet', rows: ['y = cos(x)'], mode: '2d' });
      expect(getCachedWorksheets()).toHaveLength(1);
      expect(getNimiSessionState().tutorSlot).not.toBeNull();

      const clearedSpy = vi.fn();
      const unsub = onNimiSessionCleared(clearedSpy);

      // 1. manual-disconnect (still signed in as identity-1; scope & viewKey become null)
      const manualDisconnectSnap = makeSignedInSnapshot({
        identityViewKey: 'identity-1',
        scope: null,
        runtimeStatus: 'disconnected',
        runtimeReason: 'manual-disconnect',
        hostedViewKey: null,
      });
      shell.scope = null;
      shell.snapshot = manualDisconnectSnap;
      shell.emit('nimi:scope-change', {
        scope: null,
        viewKey: null,
        retained: false,
        reason: 'manual-disconnect',
      });
      shell.emit('nimi:disconnected', { manual: true, retained: false });
      shell.emit('nimi:state-change', { snapshot: manualDisconnectSnap });

      expect(getNimiSessionState().connected).toBe(false);
      expect(getNimiSessionState().viewKey).toBeNull();
      expect(getCachedWorksheets()).toEqual([]);

      // Simulate user still having a title typed or slot summary cached prior to explicit sign-out
      wsTitleInput.value = 'Draft Before Signout';
      clearedSpy.mockClear();

      // 2. nimi:state-change-only explicit signed-out (app-shell omits nimi:scope-change when scope/viewKey already null)
      const explicitSignedOutSnap = makeSignedOutSnapshot({ explicitReason: true });
      shell.snapshot = explicitSignedOutSnap;
      shell.emit('nimi:state-change', { snapshot: explicitSignedOutSnap });

      expect(clearedSpy).toHaveBeenCalledTimes(1);
      expect(clearedSpy).toHaveBeenCalledWith('Nimi session signed out');
      expect(getNimiSessionState()).toMatchObject({
        connected: false,
        viewKey: null,
        accountLabel: null,
        tutorSlot: null,
      });
      expect(wsTitleInput.value).toBe('');

      // 3. Reconnect, then nimi:revoked -> nimi:state-change-only explicit signed-out cleans up cleanly too
      const { scope: scopeB } = makeFakeScope('connection-2', { storage: makeFakeJsonStorage() });
      const reconnectedSnap = makeSignedInSnapshot({
        identityViewKey: 'identity-2',
        scope: scopeB,
        hostedViewKey: 'web-2-1',
      });
      shell.scope = scopeB;
      shell.snapshot = reconnectedSnap;
      shell.emit('nimi:scope-change', {
        scope: scopeB,
        viewKey: 'web-2-1',
        retained: false,
        reason: 'connected',
      });
      shell.emit('nimi:state-change', { snapshot: reconnectedSnap });
      expect(getNimiSessionState().connected).toBe(true);
      expect(getNimiSessionState().tutorSlot).not.toBeNull();

      clearedSpy.mockClear();
      shell.scope = null;
      shell.snapshot = makeSignedOutSnapshot({ revoked: true });
      shell.emit('nimi:revoked', { reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' });
      expect(clearedSpy).toHaveBeenCalledWith('Nimi session revoked');
      expect(getNimiSessionState().tutorSlot).toBeNull();

      // Now explicit signed-out via nimi:state-change only after revocation
      wsTitleInput.value = 'Title After Revoke';
      clearedSpy.mockClear();
      const postRevokeSignedOutSnap = makeSignedOutSnapshot({ explicitReason: true, revoked: false });
      shell.snapshot = postRevokeSignedOutSnap;
      shell.emit('nimi:state-change', { snapshot: postRevokeSignedOutSnap });
      expect(clearedSpy).toHaveBeenCalledTimes(1);
      expect(clearedSpy).toHaveBeenCalledWith('Nimi session signed out');
      expect(getNimiSessionState()).toMatchObject({
        connected: false,
        viewKey: null,
        accountLabel: null,
        tutorSlot: null,
      });
      expect(wsTitleInput.value).toBe('');

      // Non-explicit guest signed-out state-change when already signed out must NOT spuriously re-clear
      clearedSpy.mockClear();
      shell.emit('nimi:state-change', { snapshot: makeSignedOutSnapshot({ explicitReason: false }) });
      expect(clearedSpy).not.toHaveBeenCalled();

      unsub();
    } finally {
      wsCloseBtn.click();
    }
  });
});

class FakeClassList {
  private readonly classes = new Set<string>();
  add(...names: string[]): void {
    for (const n of names) this.classes.add(n);
  }
  remove(...names: string[]): void {
    for (const n of names) this.classes.delete(n);
  }
  toggle(name: string, force?: boolean): boolean {
    if (force === true) {
      this.classes.add(name);
      return true;
    }
    if (force === false) {
      this.classes.delete(name);
      return false;
    }
    if (this.classes.has(name)) {
      this.classes.delete(name);
      return false;
    }
    this.classes.add(name);
    return true;
  }
  contains(name: string): boolean {
    return this.classes.has(name);
  }
}

class FakeDomElement {
  readonly tagName: string;
  id = '';
  className = '';
  private _textContent = '';
  type = '';
  value = '';
  placeholder = '';
  title = '';
  rows = 0;
  maxLength = 0;
  disabled = false;
  hidden = false;
  readonly style: Record<string, string> = {};
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeDomElement[] = [];
  private readonly listeners = new Map<string, Array<(event?: unknown) => void>>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get textContent(): string {
    return this._textContent;
  }

  set textContent(value: string) {
    this._textContent = value;
    this.children.length = 0;
  }

  append(...nodes: FakeDomElement[]): void {
    this.children.push(...nodes);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: (event?: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  click(): void {
    for (const listener of this.listeners.get('click') ?? []) {
      listener({ preventDefault: () => undefined, stopPropagation: () => undefined });
    }
  }

  focus(): void {
    // No-op in synthetic DOM test harness.
  }

  find(predicate: (el: FakeDomElement) => boolean): FakeDomElement | null {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const hit = child.find(predicate);
      if (hit) return hit;
    }
    return null;
  }
}

function stubPanelDom() {
  const body = new FakeDomElement('body');
  const tutorToggle = new FakeDomElement('button');
  tutorToggle.id = 'nimi-tutor-toggle';
  const worksheetsToggle = new FakeDomElement('button');
  worksheetsToggle.id = 'nimi-worksheets-toggle';

  vi.stubGlobal('window', {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: vi.fn(),
  });
  vi.stubGlobal('document', {
    body,
    createElement: (tag: string) => new FakeDomElement(tag),
    createTextNode: (text: string) => {
      const node = new FakeDomElement('#text');
      node.textContent = text;
      return node;
    },
    getElementById: (id: string) => {
      if (id === 'nimi-tutor-toggle') return tutorToggle;
      if (id === 'nimi-worksheets-toggle') return worksheetsToggle;
      return body.find(el => el.id === id);
    },
    querySelector: () => null,
  });

  return {
    body,
    tutorToggle,
    worksheetsToggle,
    get wsCloseBtn() {
      const drawer = body.find(el => el.id === 'nimi-worksheets-drawer');
      return drawer?.find(el => el.getAttribute('aria-label') === 'Close Worksheets') ?? new FakeDomElement('button');
    },
  };
}

describe('AI formula confirmation before modifying the formula editor', () => {
  it('requires explicit user confirmation before inserting or replacing equations and cancels cleanly', () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => new FakeDomElement(tag),
    });

    const insertRows = vi.fn();
    const replaceRows = vi.fn();
    const showNotice = vi.fn();
    const bridge: EquationEditorBridge = {
      getGraphContext: () => ({ mode: '2d', rows: [{ text: 'y = x^2' }] }),
      getRows: () => ['y = x^2'],
      getMode: () => '2d',
      insertRows,
      replaceRows,
      showNotice,
    };

    const block = extractAndValidateEquations('```equation\na = 2\ny = sin(a x)\n```')[0];
    const card = buildEquationCard(block, bridge) as unknown as FakeDomElement;

    const insertBtn = card.find(el => el.dataset.nimiAction === 'insert')!;
    const replaceBtn = card.find(el => el.dataset.nimiAction === 'replace')!;
    const confirmBox = card.find(el => el.className === 'nimi-eq-confirm')!;
    const confirmMsg = card.find(el => el.className === 'nimi-eq-confirm-msg')!;
    const confirmApplyBtn = card.find(el => el.dataset.nimiConfirm === 'apply')!;
    const confirmCancelBtn = card.find(el => el.dataset.nimiConfirm === 'cancel')!;

    // Rendering the AI formula card never mutates the editor automatically
    expect(confirmBox.hidden).toBe(true);
    expect(insertRows).not.toHaveBeenCalled();
    expect(replaceRows).not.toHaveBeenCalled();

    // Clicking "Replace Graph" asks for explicit confirmation without overwriting yet
    replaceBtn.click();
    expect(confirmBox.hidden).toBe(false);
    expect(confirmBox.getAttribute('data-pending-action')).toBe('replace');
    expect(confirmMsg.textContent).toContain('Overwrite 1 existing row');
    expect(replaceRows).not.toHaveBeenCalled();

    // Clicking "Cancel" leaves the formula editor untouched
    confirmCancelBtn.click();
    expect(confirmBox.hidden).toBe(true);
    expect(replaceRows).not.toHaveBeenCalled();

    // Clicking "Insert into Graph" -> "Confirm Insert" appends only after explicit confirmation
    insertBtn.click();
    expect(confirmBox.hidden).toBe(false);
    expect(confirmBox.getAttribute('data-pending-action')).toBe('insert');
    expect(insertRows).not.toHaveBeenCalled();

    confirmApplyBtn.click();
    expect(confirmBox.hidden).toBe(true);
    expect(insertRows).toHaveBeenCalledTimes(1);
    expect(insertRows).toHaveBeenCalledWith(['a = 2', 'y = sin(a x)']);
    expect(replaceRows).not.toHaveBeenCalled();

    // Clicking "Replace Graph" -> "Confirm Replace" overwrites only after explicit confirmation
    replaceBtn.click();
    expect(replaceRows).not.toHaveBeenCalled();
    confirmApplyBtn.click();
    expect(confirmBox.hidden).toBe(true);
    expect(replaceRows).toHaveBeenCalledTimes(1);
    expect(replaceRows).toHaveBeenCalledWith(['a = 2', 'y = sin(a x)']);
  });
});

describe('Stale-account write-back isolation & 0.28.0 revocation deduplication', () => {
  it('blocks stale-account tutor responses from writing back after account switch and preserves Account B stream state', async () => {
    const { body, wsCloseBtn } = stubPanelDom();
    const bridge: EquationEditorBridge = {
      getGraphContext: () => ({ mode: '2d', rows: [{ text: 'y = x^2' }] }),
      getRows: () => ['y = x^2'],
      getMode: () => '2d',
      insertRows: vi.fn(),
      replaceRows: vi.fn(),
      showNotice: vi.fn(),
    };

    try {
      initNimiPanels(bridge);
      const promptInput = body.find(el => el.id === 'nimi-tutor-prompt')!;
      const submitBtn = body.find(el => el.id === 'nimi-tutor-submit')!;
      const outputEl = body.find(el => el.id === 'nimi-tutor-output')!;
      const tutorDrawer = body.find(el => el.id === 'nimi-tutor-drawer')!;
      const statusEl = tutorDrawer.find(el => el.className.startsWith('nimi-status'))!;

      // Account A's stream resolves late with a delta/completion even after abort
      let releaseAccountA!: () => void;
      const accountAGate = new Promise<void>(resolve => {
        releaseAccountA = resolve;
      });
      const { scope: scopeA } = makeFakeScope('connection-a-1', {
        streamTurn: async () => ({
          cancel: vi.fn(async () => undefined),
          async *[Symbol.asyncIterator](): AsyncGenerator<NimiLocalAppTextTurnEvent> {
            yield { type: 'delta', text: 'Account A secret text', traceId: 'tr-a' } as NimiLocalAppTextTurnEvent;
            await accountAGate;
            yield { type: 'completed', finishReason: 'stop', traceId: 'tr-a' } as NimiLocalAppTextTurnEvent;
          },
        }),
      });

      const shell = makeFakeShell(scopeA, {
        carrier: 'hosted-web',
        identityViewKey: 'identity-a',
        hostedViewKey: 'web-a-1',
      });
      attachNimiShell(shell as unknown as NimiShellElement);
      setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeA }));

      promptInput.value = 'Plot Account A function';
      submitBtn.click();
      await new Promise(resolve => setTimeout(resolve, 0));

      // Account switches to Account B while Account A's tutor call is still in flight
      let releaseAccountB!: () => void;
      const accountBGate = new Promise<void>(resolve => {
        releaseAccountB = resolve;
      });
      const { scope: scopeB } = makeFakeScope('connection-b-1', {
        streamTurn: async () => ({
          cancel: vi.fn(async () => undefined),
          async *[Symbol.asyncIterator](): AsyncGenerator<NimiLocalAppTextTurnEvent> {
            yield { type: 'delta', text: 'Account B clean response', traceId: 'tr-b' } as NimiLocalAppTextTurnEvent;
            await accountBGate;
            yield { type: 'completed', finishReason: 'stop', traceId: 'tr-b' } as NimiLocalAppTextTurnEvent;
          },
        }),
      });
      const snapB = makeSignedInSnapshot({
        identityViewKey: 'identity-b',
        user: { displayName: 'Grace', handle: 'grace', accountId: 'acc-b' },
        scope: scopeB,
        hostedViewKey: 'web-b-1',
      });
      shell.scope = scopeB;
      shell.snapshot = snapB;
      setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeB }));
      shell.emit('nimi:scope-change', {
        scope: scopeB,
        viewKey: 'web-b-1',
        retained: false,
        reason: 'connected',
      });
      shell.emit('nimi:state-change', { snapshot: snapB });

      // Account B starts its own tutor stream BEFORE Account A's promise settles
      promptInput.value = 'Plot Account B function';
      submitBtn.click();
      await new Promise(resolve => setTimeout(resolve, 0));

      // Now Account A's delayed promise settles — MUST NOT overwrite output, status, or Account B's streaming state!
      releaseAccountA();
      await new Promise(resolve => setTimeout(resolve, 0));

      const collectText = (el: FakeDomElement): string =>
        el.textContent + el.children.map(collectText).join('');
      expect(collectText(outputEl)).not.toContain('Account A secret text');
      expect(collectText(outputEl)).toContain('Account B clean response');
      expect(submitBtn.hidden).toBe(true); // Account B is still streaming!
      expect(statusEl.textContent).not.toBe('Generation stopped.');

      releaseAccountB();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(submitBtn.hidden).toBe(false);
    } finally {
      wsCloseBtn.click();
    }
  });

  it('prevents stale in-flight worksheet reads from repopulating cache after sign-out or revocation burst', async () => {
    let releaseRead!: () => void;
    const readGate = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    const storageA = makeFakeJsonStorage();
    storageA.docs.set('worksheets/index.json', {
      format: 'equation-io.nimi-worksheets-index/v1',
      revision: 1,
      updatedAt: '2026-12-22T00:00:00.000Z',
      items: [
        {
          id: 'ws-a',
          title: 'Account A Secret Sheet',
          mode: '2d',
          rowCount: 1,
          preview: 'y = sin(x)',
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z',
          docPath: 'worksheets/items/ws-a.json',
        },
      ],
    });
    const origReadJson = storageA.readJson;
    storageA.readJson = vi.fn(async (relativePath: string) => {
      await readGate;
      return origReadJson(relativePath);
    });

    const { scope: scopeA } = makeFakeScope('connection-1', { storage: storageA });
    const shell = makeFakeShell(scopeA, {
      carrier: 'hosted-web',
      identityViewKey: 'identity-1',
      hostedViewKey: 'web-1-1',
    });
    attachNimiShell(shell as unknown as NimiShellElement);

    const clearedSpy = vi.fn();
    const unsub = onNimiSessionCleared(clearedSpy);

    const pendingList = listWorksheetsPassive();

    // Full App Shell 0.28.0 revocation burst: nimi:revoked -> nimi:scope-change -> nimi:state-change
    const revokedSnap = makeSignedOutSnapshot({ revoked: true });
    shell.scope = null;
    shell.snapshot = revokedSnap;
    shell.emit('nimi:revoked', { reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' });
    shell.emit('nimi:scope-change', {
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'revoked',
    });
    shell.emit('nimi:state-change', { snapshot: revokedSnap });

    expect(clearedSpy).toHaveBeenCalledTimes(1);
    expect(getPassiveNimiScope()).toBeNull();

    // Release Account A's stale readJson -> must NOT repopulate cachedState!
    releaseRead();
    const listRes = await pendingList;
    expect(listRes).toEqual({ connected: false, viewKey: null, items: [] });
    expect(getCachedWorksheets()).toEqual([]);

    unsub();
  });

  it('fails closed with zero storage I/O and never leaks ephemeral scope.viewKey when revoked or superseded', async () => {
    const activeStorage = makeFakeJsonStorage();
    const staleStorage = makeFakeJsonStorage();
    const { scope: activeScope } = makeFakeScope('connection-active', { storage: activeStorage });
    const { scope: staleScope } = makeFakeScope('connection-ephemeral-stale', { storage: staleStorage });

    const shell = makeFakeShell(activeScope, {
      carrier: 'hosted-web',
      identityViewKey: 'identity-1',
      hostedViewKey: 'web-1-1',
    });
    attachNimiShell(shell as unknown as NimiShellElement);

    // Save one legitimate worksheet under canonical viewKey 'web-1-1'
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: activeScope }));
    const initialSave = await saveWorksheetToNimiPc({
      title: 'Canonical Sheet',
      rows: ['y = sin(x)'],
      mode: '2d',
    });
    expect(initialSave.status).toBe('saved');
    expect(resolveScopeViewKey(activeScope)).toBe('web-1-1');
    expect(getCachedWorksheets()).toHaveLength(1);

    // 1. Superseded scope (snapshot.view.scope !== staleScope, revoked: false)
    expect(isNimiSessionRevoked()).toBe(false);
    expect(resolveScopeViewKey(staleScope)).toBeNull();
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: staleScope }));

    expect(await connectAndListWorksheets()).toEqual({ status: 'connection-required', reason: 'disconnected' });
    expect(
      await saveWorksheetToNimiPc({
        title: 'Superseded Save',
        rows: ['y = cos(x)'],
        mode: '2d',
      }),
    ).toEqual({ status: 'connection-required', reason: 'disconnected' });
    expect(await loadWorksheetFromNimiPc('ws-1')).toEqual({ status: 'connection-required', reason: 'disconnected' });
    expect(await deleteWorksheetFromNimiPc('ws-1')).toEqual({ status: 'connection-required', reason: 'disconnected' });

    expect(staleStorage.readJson).not.toHaveBeenCalled();
    expect(staleStorage.writeJson).not.toHaveBeenCalled();
    expect(staleStorage.removeJson).not.toHaveBeenCalled();
    // Canonical cache remains intact and never poisoned by ephemeral scope.viewKey
    expect(getCachedWorksheets()).toHaveLength(1);
    expect(getCachedWorksheets()[0].title).toBe('Canonical Sheet');

    // 2. Revoked snapshot (snapshot.revoked === true) -> fails closed with zero storage I/O
    shell.snapshot = makeSignedInSnapshot({
      identityViewKey: 'identity-1',
      scope: activeScope,
      hostedViewKey: 'web-1-1',
      revoked: true,
    });
    shell.emit('nimi:state-change', { snapshot: shell.snapshot });

    expect(isNimiSessionRevoked()).toBe(true);
    expect(resolveScopeViewKey(activeScope)).toBeNull();
    expect(getPassiveNimiScope()).toBeNull();
    expect(getCachedWorksheets()).toEqual([]);

    activeStorage.readJson.mockClear();
    activeStorage.writeJson.mockClear();
    activeStorage.removeJson.mockClear();
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: activeScope }));

    expect(await listWorksheetsPassive()).toEqual({ connected: false, viewKey: null, items: [] });
    expect(await connectAndListWorksheets()).toEqual({ status: 'connection-required', reason: 'revoked' });
    expect(
      await saveWorksheetToNimiPc({
        title: 'Blocked While Revoked',
        rows: ['y = x^2'],
        mode: '2d',
      }),
    ).toEqual({ status: 'connection-required', reason: 'revoked' });
    expect(await loadWorksheetFromNimiPc('ws-1')).toEqual({ status: 'connection-required', reason: 'revoked' });
    expect(await deleteWorksheetFromNimiPc('ws-1')).toEqual({ status: 'connection-required', reason: 'revoked' });

    expect(activeStorage.readJson).not.toHaveBeenCalled();
    expect(activeStorage.writeJson).not.toHaveBeenCalled();
    expect(activeStorage.removeJson).not.toHaveBeenCalled();
    expect(getCachedWorksheets()).toEqual([]);
  });
});
