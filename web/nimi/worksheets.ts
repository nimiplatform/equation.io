import type { NimiAppScope } from '@nimiplatform/app-shell';
import type { NimiJsonObject } from '@nimiplatform/sdk/contracts';
import {
  getPassiveNimiScope,
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  onNimiSessionCleared,
} from './runtime.ts';

export const WORKSHEET_INDEX_FORMAT = 'equation-io.nimi-worksheets-index/v1';
export const WORKSHEET_DOC_FORMAT = 'equation-io.nimi-worksheet/v1';
export const WORKSHEET_INDEX_PATH = 'worksheets/index.json';
export const WORKSHEET_ITEMS_PREFIX = 'worksheets/items/';
export const GUEST_DRAFT_STORAGE_KEY = 'equation-io:nimi-guest-draft:v1';

const MAX_SAVED_WORKSHEETS = 100;
const MAX_WORKSHEET_JSON_BYTES = 240 * 1024; // Stay safely under Nimi's 256 KiB per-document JSON limit.

export interface WorksheetMeta {
  readonly id: string;
  readonly title: string;
  readonly mode: '2d' | '3d';
  readonly rowCount: number;
  readonly preview: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly docPath: string;
}

export interface WorksheetDocument {
  readonly format: typeof WORKSHEET_DOC_FORMAT;
  readonly id: string;
  readonly title: string;
  readonly mode: '2d' | '3d';
  readonly rows: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorksheetIndex {
  readonly format: typeof WORKSHEET_INDEX_FORMAT;
  readonly revision: number;
  readonly updatedAt: string;
  readonly items: readonly WorksheetMeta[];
}

export interface GuestDraftSnapshot {
  readonly rows: readonly string[];
  readonly mode: '2d' | '3d';
  readonly updatedAt: string;
}

export interface SaveWorksheetInput {
  readonly id?: string;
  readonly title: string;
  readonly rows: readonly string[];
  readonly mode: '2d' | '3d';
}

export type SaveWorksheetResult =
  | { readonly status: 'saved'; readonly meta: WorksheetMeta; readonly worksheet: WorksheetDocument }
  | { readonly status: 'connection-required'; readonly reason: string };

export type LoadWorksheetResult =
  | { readonly status: 'loaded'; readonly worksheet: WorksheetDocument }
  | { readonly status: 'connection-required'; readonly reason: string }
  | { readonly status: 'not-found' };

export type DeleteWorksheetResult =
  | { readonly status: 'deleted' }
  | { readonly status: 'connection-required'; readonly reason: string };

export type ListWorksheetsResult =
  | { readonly status: 'connected'; readonly viewKey: string; readonly items: readonly WorksheetMeta[] }
  | { readonly status: 'connection-required'; readonly reason: string };

type JsonStorageClient = Pick<NimiAppScope['client']['storage'], 'readJson' | 'writeJson' | 'removeJson'>;

interface CachedWorksheetState {
  readonly viewKey: string;
  readonly items: readonly WorksheetMeta[];
  readonly revision: number;
}

let cachedState: CachedWorksheetState | null = null;
const dismissedGuestPromptViewKeys = new Set<string>();

onNimiSessionCleared(() => {
  cachedState = null;
  dismissedGuestPromptViewKeys.clear();
});

export function clearWorksheetCache(): void {
  cachedState = null;
  dismissedGuestPromptViewKeys.clear();
}

export function getCachedWorksheets(): readonly WorksheetMeta[] {
  return cachedState?.items ?? [];
}

export function isGuestDraftPromptDismissed(viewKey: string | null): boolean {
  return Boolean(viewKey && dismissedGuestPromptViewKeys.has(viewKey));
}

export function dismissGuestDraftPrompt(viewKey: string | null): void {
  if (viewKey) dismissedGuestPromptViewKeys.add(viewKey);
}

/**
 * Local guest-mode draft helpers. Strictly isolated in browser `localStorage`;
 * NEVER merged automatically into an authenticated Nimi PC account.
 */
export function recordGuestDraft(rows: readonly string[], mode: '2d' | '3d'): void {
  const cleaned = rows.map(r => r.trim()).filter(Boolean);
  if (cleaned.length === 0) return;
  try {
    const payload: GuestDraftSnapshot = {
      rows: cleaned,
      mode,
      updatedAt: new Date().toISOString(),
    };
    localStorage.setItem(GUEST_DRAFT_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private-browsing errors.
  }
}

export function readGuestDraft(): GuestDraftSnapshot | null {
  try {
    const raw = localStorage.getItem(GUEST_DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as { rows?: unknown; mode?: unknown; updatedAt?: unknown };
    if (!Array.isArray(obj.rows) || !obj.rows.every(r => typeof r === 'string')) return null;
    const rows = obj.rows.map(r => r.trim()).filter(Boolean);
    if (rows.length === 0) return null;
    return {
      rows,
      mode: obj.mode === '3d' ? '3d' : '2d',
      updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function clearGuestDraft(): void {
  try {
    localStorage.removeItem(GUEST_DRAFT_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; reasonCode?: unknown; status?: unknown; message?: unknown };
  const code = typeof record.code === 'string' ? record.code : '';
  const reasonCode = typeof record.reasonCode === 'string' ? record.reasonCode : '';
  const message = typeof record.message === 'string' ? record.message : '';
  const combined = `${code} ${reasonCode} ${message}`.toLowerCase();
  return (
    record.status === 404 ||
    combined.includes('not-found') ||
    combined.includes('not_found') ||
    combined.includes('not found') ||
    combined.includes('enoent') ||
    combined.includes('missing')
  );
}

function parseWorksheetIndex(value: unknown): WorksheetIndex | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj.format !== WORKSHEET_INDEX_FORMAT || !Array.isArray(obj.items)) return null;
  const items: WorksheetMeta[] = [];
  for (const raw of obj.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    if (
      typeof entry.id !== 'string' ||
      typeof entry.title !== 'string' ||
      typeof entry.docPath !== 'string' ||
      typeof entry.updatedAt !== 'string'
    ) {
      continue;
    }
    items.push({
      id: entry.id,
      title: entry.title,
      mode: entry.mode === '3d' ? '3d' : '2d',
      rowCount: typeof entry.rowCount === 'number' && Number.isFinite(entry.rowCount) ? entry.rowCount : 0,
      preview: typeof entry.preview === 'string' ? entry.preview : '',
      createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : entry.updatedAt,
      updatedAt: entry.updatedAt,
      docPath: entry.docPath,
    });
  }
  return {
    format: WORKSHEET_INDEX_FORMAT,
    revision: typeof obj.revision === 'number' && Number.isFinite(obj.revision) ? obj.revision : 0,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
    items,
  };
}

function parseWorksheetDocument(value: unknown): WorksheetDocument | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj.format !== WORKSHEET_DOC_FORMAT) return null;
  if (typeof obj.id !== 'string' || typeof obj.title !== 'string' || !Array.isArray(obj.rows)) return null;
  const rows = obj.rows.filter((r): r is string => typeof r === 'string');
  const updatedAt = typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString();
  return {
    format: WORKSHEET_DOC_FORMAT,
    id: obj.id,
    title: obj.title,
    mode: obj.mode === '3d' ? '3d' : '2d',
    rows,
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : updatedAt,
    updatedAt,
  };
}

async function readIndex(storage: JsonStorageClient): Promise<WorksheetIndex | null> {
  try {
    const doc = await storage.readJson(WORKSHEET_INDEX_PATH);
    if (!doc || doc.value === null || doc.value === undefined) return null;
    return parseWorksheetIndex(doc.value);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

function sanitizeIdPart(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return cleaned || 'worksheet';
}

function makeWorksheetId(title: string): string {
  const slug = sanitizeIdPart(title);
  const suffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${slug}-${suffix}`;
}

function buildPreview(rows: readonly string[]): string {
  const firstMeaningful = rows.find(r => r.trim() && !r.trim().startsWith('#')) ?? rows[0] ?? '';
  return firstMeaningful.trim().slice(0, 72);
}

function serializeWorksheetDoc(doc: WorksheetDocument): NimiJsonObject {
  return {
    format: doc.format,
    id: doc.id,
    title: doc.title,
    mode: doc.mode,
    rows: [...doc.rows],
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function serializeWorksheetIndex(index: WorksheetIndex): NimiJsonObject {
  return {
    format: index.format,
    revision: index.revision,
    updatedAt: index.updatedAt,
    items: index.items.map(item => ({
      id: item.id,
      title: item.title,
      mode: item.mode,
      rowCount: item.rowCount,
      preview: item.preview,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      docPath: item.docPath,
    })),
  };
}

/**
 * Passive listing: reads saved worksheets ONLY if already passively connected.
 * Never opens Nimi Center or prompts for sign-in.
 */
export async function listWorksheetsPassive(): Promise<{
  readonly connected: boolean;
  readonly viewKey: string | null;
  readonly items: readonly WorksheetMeta[];
}> {
  const scope = getPassiveNimiScope();
  if (!scope) {
    cachedState = null;
    return { connected: false, viewKey: null, items: [] };
  }

  const index = await readIndex(scope.client.storage);
  const items = [...(index?.items ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  cachedState = {
    viewKey: scope.viewKey,
    items,
    revision: index?.revision ?? 0,
  };
  return { connected: true, viewKey: scope.viewKey, items };
}

/** Explicit user-initiated connect & list for the Worksheets drawer. */
export async function connectAndListWorksheets(): Promise<ListWorksheetsResult> {
  const guard = await guardNimiRuntime({
    feature: 'Nimi PC Worksheets',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { status: 'connection-required', reason: guard.reason };
    }
    throw new Error('Nimi PC Worksheets unavailable.');
  }

  const scope = guard.scope;
  if (scope.signal.aborted) {
    return { status: 'connection-required', reason: 'disconnected' };
  }

  const index = await readIndex(scope.client.storage);
  const items = [...(index?.items ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  cachedState = {
    viewKey: scope.viewKey,
    items,
    revision: index?.revision ?? 0,
  };
  return { status: 'connected', viewKey: scope.viewKey, items };
}

export async function saveWorksheetToNimiPc(input: SaveWorksheetInput): Promise<SaveWorksheetResult> {
  const title = input.title.trim() || 'Untitled Worksheet';
  const rows = input.rows.map(r => r.replace(/\r\n/g, '\n')).filter(r => r.trim().length > 0);
  if (rows.length === 0) {
    throw new Error('Add at least one equation before saving a worksheet.');
  }

  const guard = await guardNimiRuntime({
    feature: 'Save Worksheet to Nimi PC',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { status: 'connection-required', reason: guard.reason };
    }
    throw new Error('Unable to save worksheet to Nimi PC.');
  }

  const scope = guard.scope;
  if (scope.signal.aborted) {
    return { status: 'connection-required', reason: 'disconnected' };
  }

  const storage = scope.client.storage;
  const currentIndex = await readIndex(storage);
  const existing = input.id ? currentIndex?.items.find(item => item.id === input.id) : undefined;
  const now = new Date().toISOString();
  const id = existing?.id ?? input.id ?? makeWorksheetId(title);
  const docPath = existing?.docPath ?? `${WORKSHEET_ITEMS_PREFIX}${id}.json`;

  const worksheet: WorksheetDocument = {
    format: WORKSHEET_DOC_FORMAT,
    id,
    title,
    mode: input.mode,
    rows,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  const docPayload = serializeWorksheetDoc(worksheet);
  const estimatedBytes = new TextEncoder().encode(JSON.stringify(docPayload)).byteLength;
  if (estimatedBytes > MAX_WORKSHEET_JSON_BYTES) {
    throw new Error('Worksheet is too large for JSON storage (limit 256 KiB).');
  }

  const writtenDoc = await storage.writeJson(docPath, docPayload);
  if (scope.signal.aborted || !writtenDoc || writtenDoc.sizeBytes <= 0) {
    throw new Error('Nimi PC storage did not confirm writing the worksheet.');
  }

  const meta: WorksheetMeta = {
    id,
    title,
    mode: input.mode,
    rowCount: rows.length,
    preview: buildPreview(rows),
    createdAt: worksheet.createdAt,
    updatedAt: now,
    docPath,
  };

  const nextItems = [meta, ...(currentIndex?.items ?? []).filter(item => item.id !== id)].slice(0, MAX_SAVED_WORKSHEETS);
  const nextIndex: WorksheetIndex = {
    format: WORKSHEET_INDEX_FORMAT,
    revision: (currentIndex?.revision ?? 0) + 1,
    updatedAt: now,
    items: nextItems,
  };

  const writtenIndex = await storage.writeJson(WORKSHEET_INDEX_PATH, serializeWorksheetIndex(nextIndex));
  if (scope.signal.aborted || !writtenIndex || writtenIndex.sizeBytes <= 0) {
    throw new Error('Nimi PC storage did not confirm updating the worksheets index.');
  }

  cachedState = {
    viewKey: scope.viewKey,
    items: nextItems,
    revision: nextIndex.revision,
  };

  return { status: 'saved', meta, worksheet };
}

export async function loadWorksheetFromNimiPc(id: string): Promise<LoadWorksheetResult> {
  const guard = await guardNimiRuntime({
    feature: 'Open Worksheet from Nimi PC',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { status: 'connection-required', reason: guard.reason };
    }
    throw new Error('Unable to open worksheet from Nimi PC.');
  }

  const scope = guard.scope;
  if (scope.signal.aborted) {
    return { status: 'connection-required', reason: 'disconnected' };
  }

  const storage = scope.client.storage;
  const index = await readIndex(storage);
  const meta = index?.items.find(item => item.id === id);
  const docPath = meta?.docPath ?? `${WORKSHEET_ITEMS_PREFIX}${id}.json`;

  try {
    const doc = await storage.readJson(docPath);
    const parsed = doc ? parseWorksheetDocument(doc.value) : null;
    if (!parsed) return { status: 'not-found' };
    return { status: 'loaded', worksheet: parsed };
  } catch (error) {
    if (isNotFoundError(error)) return { status: 'not-found' };
    throw error;
  }
}

export async function deleteWorksheetFromNimiPc(id: string): Promise<DeleteWorksheetResult> {
  const guard = await guardNimiRuntime({
    feature: 'Delete Worksheet from Nimi PC',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { status: 'connection-required', reason: guard.reason };
    }
    throw new Error('Unable to delete worksheet from Nimi PC.');
  }

  const scope = guard.scope;
  if (scope.signal.aborted) {
    return { status: 'connection-required', reason: 'disconnected' };
  }

  const storage = scope.client.storage;
  const currentIndex = await readIndex(storage);
  const target = currentIndex?.items.find(item => item.id === id);
  const docPath = target?.docPath ?? `${WORKSHEET_ITEMS_PREFIX}${id}.json`;

  try {
    await storage.removeJson(docPath);
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
  }

  const nextItems = (currentIndex?.items ?? []).filter(item => item.id !== id);
  const nextIndex: WorksheetIndex = {
    format: WORKSHEET_INDEX_FORMAT,
    revision: (currentIndex?.revision ?? 0) + 1,
    updatedAt: new Date().toISOString(),
    items: nextItems,
  };
  await storage.writeJson(WORKSHEET_INDEX_PATH, serializeWorksheetIndex(nextIndex));

  cachedState = {
    viewKey: scope.viewKey,
    items: nextItems,
    revision: nextIndex.revision,
  };

  return { status: 'deleted' };
}

/**
 * Explicit user-initiated import of a local guest draft into Nimi PC Worksheets.
 * Never called automatically on connect.
 */
export async function importGuestDraftToNimiPc(title?: string): Promise<SaveWorksheetResult | null> {
  const draft = readGuestDraft();
  if (!draft) return null;
  const result = await saveWorksheetToNimiPc({
    title: title?.trim() || 'Imported Guest Worksheet',
    rows: draft.rows,
    mode: draft.mode,
  });
  if (result.status === 'saved') {
    clearGuestDraft();
  }
  return result;
}
