import type { NimiLocalAppTextMessage } from '@nimiplatform/sdk/app';
import { analyzeRows } from '../../lib/analysis.ts';
import { splitStatements } from '../../lib/statements.ts';
import {
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  NimiConnectionRequiredError,
  registerActiveNimiOperation,
  TUTOR_SLOT_ID,
} from './runtime.ts';

export type TutorMode = 'nl-to-eq' | 'explain';

export interface PlottedRowContext {
  readonly text: string;
  readonly info?: string;
  readonly error?: string;
  readonly kind?: string;
}

export interface GraphContextSnapshot {
  readonly mode: '2d' | '3d';
  readonly rows: readonly PlottedRowContext[];
}

export interface ValidatedEquationBlock {
  readonly rows: readonly string[];
  readonly validCount: number;
  readonly errors: readonly { readonly row: string; readonly error: string }[];
}

export interface TutorStreamOptions {
  readonly mode: TutorMode;
  readonly prompt: string;
  readonly graph?: GraphContextSnapshot;
  readonly signal?: AbortSignal;
  readonly temperature?: number;
  readonly onDelta: (delta: string) => void;
}

export type TutorStreamResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly finishReason: 'stop' | 'length' | 'tool-calls' | 'content-filter';
      readonly equationBlocks: readonly ValidatedEquationBlock[];
    }
  | {
      readonly ok: false;
      readonly blocked: true;
      readonly reason: string;
    }
  | {
      readonly ok: false;
      readonly cancelled: true;
      readonly partialText: string;
    };

export const EQUATION_SYNTAX_GUIDE = [
  'Equation.io Syntax Rules (strictly follow these so every row compiles in Equation.io):',
  '- Put one statement per line (or separate with `;`). Prefix headings/comments with `# `.',
  '- Operators: `+ - * / ^`, implicit multiplication (`2x`, `x y`, `2cos(x)`), absolute value `|x|`.',
  '- Always parenthesize function arguments: `sin(x)`, `cos(x)`, `exp(x)`, `ln(x)`, `log(x)`, `sqrt(x)`, `atan2(y, x)`, `abs(x)`.',
  '- Constants: `pi`, `e`, imaginary `i`. NEVER define `t = ...` (`t` is reserved animation time!). NEVER define `x = ...` or `y = ...` as sliders (`x, y, z` are spatial coords; `u, v` are parametric parameters; `w` is complex `x + i y`).',
  '- Sliders: simple constant rows like `a = 1` or bounded sliders `b = clamp(0.25, 0, 2)` (a trailing `# label` adds a caption).',
  '- 2D curves & regions: `y = exp(-b x) cos(w x)`, `x^2 + y^2 = r^2`, `y <= sin(x)`.',
  '- Symbolic calculus: `f(x) = x^3 - 2x`, `g(x) = d/dx f(x)`, `sum[n=1..N] (-1)^(n+1) sin(n x)/n`, `int[0..a] f(x) dx`.',
  '- 3D surfaces & parametric curves: `z = x^2 - y^2`, `(cos(2pi u)(2 + cos(2pi v)), sin(2pi u)(2 + cos(2pi v)), sin(2pi v))`.',
  '- Vector fields, phase portraits & ODEs: `(-y, x)`, `(x\', y\') = (y, -sin(x) - b y)`, `y\' = x - y`.',
  '- Complex functions: `domain((w^3 - 1)/w)`, `iter(z^2 + w)`.',
  '- Piecewise / domain restrictions: `{x > 0: exp(-b x) cos(w x)}` or `{x < 0: -x, x^2}`.',
  '- Viewport framing (optional): `view(x = -6..6, y = -4..4)`.',
].join('\n');

const NL_TO_EQ_SYSTEM_PROMPT = [
  'You are the Equation.io AI Math & Graphing Tutor.',
  'Translate the user\'s math or physics description into clean, directly plottable Equation.io expressions.',
  '',
  EQUATION_SYNTAX_GUIDE,
  '',
  'Output format:',
  '1. First, output ONE fenced code block labeled ```equation containing ONLY valid Equation.io rows (one per line, no bullet points, no markdown formatting inside the block). Include interactive parameter slider rows (with `clamp(val, min, max)` when a specific physical range helps) and an optional `# Title` comment row.',
  '2. Then briefly explain (3-5 concise bullets) what the graph shows, key mathematical properties, and how dragging the slider(s) changes the geometry or physics.',
].join('\n');

const EXPLAIN_SYSTEM_PROMPT = [
  'You are the Equation.io AI Math & Graphing Tutor.',
  'Analyze and explain the user\'s currently plotted Equation.io graph clearly, accurately, and intuitively.',
  'Cover what each plotted row represents, key features (domain, symmetry, intercepts, asymptotes, derivatives/extrema, or physical meaning), and fix any compiler errors if present.',
  'If you propose corrected rows, derivatives, tangent lines, or interactive slider explorations the user can plot directly, put those ready-to-plot Equation.io lines inside a fenced ```equation code block following these rules:',
  '',
  EQUATION_SYNTAX_GUIDE,
].join('\n');

export function serializeGraphContext(graph: GraphContextSnapshot): string {
  const nonEmpty = graph.rows.filter(r => r.text.trim().length > 0);
  if (nonEmpty.length === 0) {
    return 'Current canvas: empty (no equations entered yet).';
  }

  const lines = [`Current canvas mode: ${graph.mode.toUpperCase()} (${nonEmpty.length} row${nonEmpty.length === 1 ? '' : 's'})`];
  nonEmpty.forEach((row, index) => {
    const parts = [`${index + 1}. \`${row.text}\``];
    if (row.kind) parts.push(`[${row.kind}]`);
    if (row.info) parts.push(`readout: ${row.info}`);
    if (row.error) parts.push(`ERROR: ${row.error}`);
    lines.push(parts.join(' — '));
  });
  return lines.join('\n');
}

function cleanEquationLine(raw: string): string {
  let line = raw.trim();
  if (!line) return '';
  // Strip accidental markdown bullet/numbering prefixes outside comments.
  if (!line.startsWith('#')) {
    line = line.replace(/^[-*•]\s+/, '').replace(/^\d+[.)]\s+/, '');
  }
  // Strip wrapping backticks if a model wrapped a single equation line.
  if (line.startsWith('`') && line.endsWith('`') && line.length >= 2) {
    line = line.slice(1, -1).trim();
  }
  return line;
}

/**
 * Extracts fenced Equation.io blocks from AI Markdown output and validates every
 * extracted row against Equation.io's real compiler (`analyzeRows`).
 */
export function extractAndValidateEquations(markdown: string): ValidatedEquationBlock[] {
  const blocks: ValidatedEquationBlock[] = [];
  const fenceRegex = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;

  while ((match = fenceRegex.exec(markdown)) !== null) {
    const lang = (match[1] ?? '').toLowerCase();
    // Accept equation / eq / math / plain unlabeled fences; skip obviously non-equation blocks like json/html.
    if (lang && !['equation', 'eq', 'equations', 'math', 'txt', 'text', 'plaintext'].includes(lang)) {
      continue;
    }

    const rawBody = match[2] ?? '';
    const rows: string[] = [];
    for (const rawLine of rawBody.split(/\r?\n/)) {
      const cleaned = cleanEquationLine(rawLine);
      if (!cleaned) continue;
      if (cleaned.startsWith('#')) {
        rows.push(cleaned);
        continue;
      }
      for (const part of splitStatements(cleaned)) {
        const trimmed = part.trim();
        if (trimmed) rows.push(trimmed);
      }
    }

    if (rows.length === 0) continue;

    const analysis = analyzeRows(rows);
    const errors: { row: string; error: string }[] = [];
    let validCount = 0;

    analysis.rows.forEach((analyzed, idx) => {
      const text = rows[idx] ?? analyzed.text;
      if (analyzed.error) {
        errors.push({ row: text, error: analyzed.error });
      } else {
        validCount++;
      }
    });

    blocks.push({ rows, validCount, errors });
  }

  return blocks;
}

export function buildTutorMessages(
  mode: TutorMode,
  prompt: string,
  graph?: GraphContextSnapshot,
): NimiLocalAppTextMessage[] {
  const trimmed = prompt.trim();
  if (mode === 'explain') {
    const contextBlock = graph ? serializeGraphContext(graph) : 'Current canvas: unavailable.';
    const userPrompt = [
      contextBlock,
      '',
      trimmed || 'Explain the currently plotted graph: what each row draws, key mathematical properties, and useful parameter explorations.',
    ].join('\n');
    return [
      { role: 'system', text: EXPLAIN_SYSTEM_PROMPT },
      { role: 'user', text: userPrompt },
    ];
  }

  const contextHint =
    graph && graph.rows.some(r => r.text.trim())
      ? `\n\nFor reference, the canvas currently has:\n${serializeGraphContext(graph)}`
      : '';

  return [
    { role: 'system', text: NL_TO_EQ_SYSTEM_PROMPT },
    { role: 'user', text: `${trimmed}${contextHint}` },
  ];
}

export async function streamTutorTurn(options: TutorStreamOptions): Promise<TutorStreamResult> {
  const trimmedPrompt = options.prompt.trim();
  if (options.mode === 'nl-to-eq' && !trimmedPrompt) {
    throw new Error('Describe a math or physics graph to generate equations.');
  }

  const feature = options.mode === 'explain' ? 'AI Math Tutor (Explain Graph)' : 'AI Math Tutor (Describe to Equation)';
  const guard = await guardNimiRuntime({
    feature,
    action: 'ai',
    slotId: TUTOR_SLOT_ID,
  });

  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { ok: false, blocked: true, reason: guard.reason };
    }
    throw new NimiConnectionRequiredError(guard, feature);
  }

  const scope = guard.scope;
  if (scope.signal.aborted || options.signal?.aborted) {
    return { ok: false, cancelled: true, partialText: '' };
  }

  const messages = buildTutorMessages(options.mode, trimmedPrompt, options.graph);
  const temperature =
    typeof options.temperature === 'number' && Number.isFinite(options.temperature)
      ? Math.max(0, Math.min(2, options.temperature))
      : 0.3;

  let cancelled = false;
  let cancelStream: (() => Promise<void>) | null = null;
  const triggerCancel = () => {
    cancelled = true;
    void cancelStream?.().catch(() => undefined);
  };

  const unregister = registerActiveNimiOperation(triggerCancel);
  const onScopeAbort = () => triggerCancel();
  const onCallerAbort = () => triggerCancel();
  scope.signal.addEventListener('abort', onScopeAbort, { once: true });
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  let accumulated = '';
  let finishReason: 'stop' | 'length' | 'tool-calls' | 'content-filter' = 'stop';
  let sawTerminal = false;

  try {
    const stream = await scope.client.ai.text.streamTurn({
      selection: { slotId: TUTOR_SLOT_ID },
      messages,
      temperature,
    });
    cancelStream = () => stream.cancel();

    if (cancelled || scope.signal.aborted || options.signal?.aborted) {
      await stream.cancel().catch(() => undefined);
      return { ok: false, cancelled: true, partialText: accumulated };
    }

    for await (const event of stream) {
      if (cancelled || scope.signal.aborted || options.signal?.aborted) {
        await stream.cancel().catch(() => undefined);
        return { ok: false, cancelled: true, partialText: accumulated };
      }
      if (event.type === 'delta') {
        accumulated += event.text;
        options.onDelta(event.text);
      } else if (event.type === 'completed') {
        sawTerminal = true;
        finishReason = event.finishReason;
        break;
      } else if (event.type === 'failed') {
        sawTerminal = true;
        throw new Error(event.actionHint || `Nimi AI Tutor failed (${event.reasonCode})`);
      }
    }

    if (cancelled) {
      return { ok: false, cancelled: true, partialText: accumulated };
    }
    if (!sawTerminal) {
      throw new Error('Nimi Runtime stream ended before completion.');
    }

    return {
      ok: true,
      text: accumulated,
      finishReason,
      equationBlocks: extractAndValidateEquations(accumulated),
    };
  } catch (error) {
    if (cancelled || options.signal?.aborted || scope.signal.aborted) {
      return { ok: false, cancelled: true, partialText: accumulated };
    }
    throw error;
  } finally {
    unregister();
    scope.signal.removeEventListener('abort', onScopeAbort);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}
