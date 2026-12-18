import type { NimiAppScope, NimiRequireRuntimeResult, NimiShellElement, NimiShellSlotState } from '@nimiplatform/app-shell';
import type { NimiLocalAppTextTurnEvent } from '@nimiplatform/sdk/app';
import type { NimiJsonValue } from '@nimiplatform/sdk/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachNimiShell,
  getNimiSessionState,
  initNimiLifecycle,
  isNimiSlotReady,
  isTutorSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  onNimiSessionCleared,
  resetNimiLifecycleForTests,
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

function makeFakeShell(initialScope: NimiAppScope | null = null, initialSlot?: NimiShellSlotState | null) {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  let currentScope = initialScope;
  let currentSlot: NimiShellSlotState | null =
    initialSlot !== undefined
      ? initialSlot
      : {
          slotId: TUTOR_SLOT_ID,
          label: 'AI Math & Graphing Tutor',
          modelName: 'test-math-llm',
          source: 'cloud',
          posture: 'cloud-configured',
          ready: true,
        };

  const shell = {
    get scope() {
      return currentScope;
    },
    set scope(next: NimiAppScope | null) {
      currentScope = next;
    },
    setSlotState(next: NimiShellSlotState | null) {
      currentSlot = next;
    },
    snapshot: {
      identity: {
        status: initialScope ? 'signed-in' : 'signed-out',
        user: initialScope ? { displayName: 'Ada Lovelace', handle: 'ada' } : null,
      },
      pendingRevocation: false,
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
      label: 'AI Math & Graphing Tutor',
      modelName: '',
      source: 'unconfigured',
      posture: 'unconfigured',
      ready: false,
    });
    attachNimiShell(shell as unknown as NimiShellElement);

    expect(isTutorSlotReady()).toBe(false);
    expect(getNimiSessionState().tutorSlot?.ready).toBe(false);

    const readySlot: NimiShellSlotState = {
      slotId: TUTOR_SLOT_ID,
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
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: grpcScope }));

    const listedEmpty = await connectAndListWorksheets();
    expect(listedEmpty).toEqual({ status: 'connected', viewKey: 'acct-grpc', items: [] });

    // 3. Non-not-found errors (e.g., plain message containing 'missing' without a storage not-found code) propagate
    const failingStorage = makeFakeJsonStorage(() => new Error('Network error: missing auth header'));
    const { scope: failScope } = makeFakeScope('acct-fail', { storage: failingStorage });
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
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

    await expect(
      saveWorksheetToNimiPc({
        title: 'Failed Write',
        rows: ['y = x^2'],
        mode: '2d',
      }),
    ).rejects.toThrow('Nimi PC offline');
  });

  it('preserves user state & cached worksheets on transient disconnect while aborting in-flight AI streams', async () => {
    const cancelSpy = vi.fn(async () => undefined);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });

    const storageA = makeFakeJsonStorage();
    const { scope: scopeA } = makeFakeScope('acct-a', {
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

    const shell = makeFakeShell(scopeA);
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeA }));

    const saved = await saveWorksheetToNimiPc({
      title: 'Transient Test Graph',
      rows: ['y = sin(x)'],
      mode: '2d',
    });
    expect(saved.status).toBe('saved');
    expect(getCachedWorksheets()).toHaveLength(1);

    const clearedSpy = vi.fn();
    const unsub = onNimiSessionCleared(clearedSpy);

    const streamPromise = streamTutorTurn({
      mode: 'nl-to-eq',
      prompt: 'Plot a wave',
      onDelta: () => {
        shell.scope = null;
        shell.emit('nimi:scope-change', {
          scope: null,
          viewKey: 'acct-a',
          retained: true,
          reason: 'transient-disconnect',
        });
        release();
      },
    });

    const streamResult = await streamPromise;
    unsub();

    // In-flight AI stream was aborted cleanly
    expect(cancelSpy).toHaveBeenCalled();
    expect(streamResult).toEqual({ ok: false, cancelled: true, partialText: 'In progress...' });
    // Session is disconnected, but retained state and cached worksheets were NOT wiped
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBe('acct-a');
    expect(clearedSpy).not.toHaveBeenCalled();
    expect(getCachedWorksheets()).toHaveLength(1);
    expect((await listWorksheetsPassive()).items).toHaveLength(1);
  });

  it('purges private Nimi PC worksheet caches on explicit sign-out, revocation, or account switch', async () => {
    const storageA = makeFakeJsonStorage();
    const { scope: scopeA } = makeFakeScope('acct-a', { storage: storageA });
    const shell = makeFakeShell(scopeA);
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeA }));

    const saved = await saveWorksheetToNimiPc({
      title: 'Account A Graph',
      rows: ['y = sin(x) + cos(2x)'],
      mode: '2d',
    });
    expect(saved.status).toBe('saved');
    expect(getCachedWorksheets()).toHaveLength(1);

    // 1. Switch account from acct-a -> acct-b: Account A's cached worksheets are purged immediately
    const storageB = makeFakeJsonStorage();
    const { scope: scopeB } = makeFakeScope('acct-b', { storage: storageB });
    shell.scope = scopeB;
    shell.emit('nimi:scope-change', {
      scope: scopeB,
      viewKey: 'acct-b',
      retained: false,
      reason: 'connected',
    });

    expect(getCachedWorksheets()).toEqual([]);
    expect(getNimiSessionState().viewKey).toBe('acct-b');

    // Save something under Account B, then explicitly sign out
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeB }));
    await saveWorksheetToNimiPc({ title: 'Account B Graph', rows: ['y = x^3'], mode: '2d' });
    expect(getCachedWorksheets()).toHaveLength(1);

    // 2. Explicit sign-out clears private Nimi PC cache completely
    shell.scope = null;
    shell.emit('nimi:scope-change', {
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'signed-out',
    });
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getCachedWorksheets()).toEqual([]);
  });
});
