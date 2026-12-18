import type { NimiAppScope, NimiRequireRuntimeResult, NimiShellElement } from '@nimiplatform/app-shell';
import type { NimiLocalAppTextTurnEvent } from '@nimiplatform/sdk/app';
import type { NimiJsonValue } from '@nimiplatform/sdk/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachNimiShell,
  getNimiSessionState,
  initNimiLifecycle,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  onNimiSessionCleared,
  resetNimiLifecycleForTests,
  setRequireRuntimeOverride,
  TUTOR_SLOT_ID,
} from './runtime.ts';
import { extractAndValidateEquations, serializeGraphContext, streamTutorTurn } from './tutor-client.ts';
import {
  clearGuestDraft,
  clearWorksheetCache,
  connectAndListWorksheets,
  deleteWorksheetFromNimiPc,
  dismissGuestDraftPrompt,
  getCachedWorksheets,
  importGuestDraftToNimiPc,
  isGuestDraftPromptDismissed,
  listWorksheetsPassive,
  loadWorksheetFromNimiPc,
  readGuestDraft,
  recordGuestDraft,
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

function makeFakeJsonStorage() {
  const docs = new Map<string, NimiJsonValue>();
  return {
    docs,
    readJson: vi.fn(async (relativePath: string) => {
      if (!docs.has(relativePath)) {
        const err = new Error(`Not found: ${relativePath}`) as Error & { status?: number; code?: string };
        err.status = 404;
        err.code = 'NOT_FOUND';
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

function makeFakeShell(initialScope: NimiAppScope | null = null) {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  let currentScope = initialScope;

  const shell = {
    get scope() {
      return currentScope;
    },
    set scope(next: NimiAppScope | null) {
      currentScope = next;
    },
    snapshot: {
      identity: {
        status: initialScope ? 'signed-in' : 'signed-out',
        user: initialScope ? { displayName: 'Ada Lovelace', handle: 'ada' } : null,
      },
      pendingRevocation: false,
    },
    getSlotState: vi.fn((slotId: string) =>
      slotId === TUTOR_SLOT_ID ? { modelName: 'test-math-llm', source: 'cloud', posture: 'ready' } : null,
    ),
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
  clearGuestDraft();
});

afterEach(() => {
  resetNimiLifecycleForTests();
  clearWorksheetCache();
  clearGuestDraft();
  vi.unstubAllGlobals();
});

describe('Nimi guest-preview passive startup', () => {
  it('never calls requireNimiRuntime during passive startup or passive worksheet listing', async () => {
    const requireSpy = vi.fn<() => Promise<NimiRequireRuntimeResult>>();
    setRequireRuntimeOverride(requireSpy);

    initNimiLifecycle();
    const passive = await listWorksheetsPassive();

    expect(requireSpy).not.toHaveBeenCalled();
    expect(passive).toEqual({ connected: false, viewKey: null, items: [] });
    expect(getNimiSessionState().connected).toBe(false);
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

describe('Nimi PC Saved Worksheets & Guest-Draft Isolation', () => {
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

  it('never claims saved when disconnected or when writeJson fails', async () => {
    setRequireRuntimeOverride(async () => ({
      ok: false as const,
      reason: 'disconnected' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
    }));

    const blocked = await saveWorksheetToNimiPc({
      title: 'Offline Graph',
      rows: ['y = x^2'],
      mode: '2d',
    });
    expect(blocked).toEqual({ status: 'connection-required', reason: 'disconnected' });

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

  it('keeps guest drafts isolated until explicitly imported, and purges caches on scope change or account switch', async () => {
    // 1. User edits while disconnected in guest mode
    recordGuestDraft(['y = sin(x) + cos(2x)'], '2d');
    expect(readGuestDraft()?.rows).toEqual(['y = sin(x) + cos(2x)']);

    // 2. Connect as Account A: guest draft is NOT silently merged into Account A's storage
    const storageA = makeFakeJsonStorage();
    const { scope: scopeA } = makeFakeScope('acct-a', { storage: storageA });
    const shell = makeFakeShell(scopeA);
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeA }));

    const listedBeforeImport = await listWorksheetsPassive();
    expect(listedBeforeImport.connected).toBe(true);
    expect(listedBeforeImport.items).toHaveLength(0);
    expect(storageA.writeJson).not.toHaveBeenCalled();

    // 3. Dismissing prompt is tracked per viewKey; explicit import writes to Nimi PC and clears local draft
    expect(isGuestDraftPromptDismissed('acct-a')).toBe(false);
    dismissGuestDraftPrompt('acct-a');
    expect(isGuestDraftPromptDismissed('acct-a')).toBe(true);

    const imported = await importGuestDraftToNimiPc('My Guest Graph');
    expect(imported?.status).toBe('saved');
    expect(readGuestDraft()).toBeNull();
    expect(getCachedWorksheets()).toHaveLength(1);

    // 4. Switch account from acct-a -> acct-b: Account A's cached worksheets & prompt state are immediately purged
    const storageB = makeFakeJsonStorage();
    const { scope: scopeB } = makeFakeScope('acct-b', { storage: storageB });
    shell.scope = scopeB;
    shell.emit('nimi:scope-change', { scope: scopeB });

    expect(getCachedWorksheets()).toEqual([]);
    expect(isGuestDraftPromptDismissed('acct-a')).toBe(false);

    // 5. Sign-out / scope null clears authenticated state completely
    shell.scope = null;
    shell.emit('nimi:scope-change', { scope: null });
    expect(getNimiSessionState().connected).toBe(false);
    expect(getCachedWorksheets()).toEqual([]);
  });
});
