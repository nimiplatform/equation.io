import {
  getNimiSessionState,
  initNimiLifecycle,
  isTutorSlotReady,
  onNimiSessionCleared,
  subscribeNimiSession,
  TUTOR_SLOT_ID,
} from './runtime.ts';
import {
  extractAndValidateEquations,
  streamTutorTurn,
  type GraphContextSnapshot,
  type TutorMode,
  type ValidatedEquationBlock,
} from './tutor-client.ts';
import {
  connectAndListWorksheets,
  deleteWorksheetFromNimiPc,
  listWorksheetsPassive,
  loadWorksheetFromNimiPc,
  saveWorksheetToNimiPc,
  type WorksheetMeta,
} from './worksheets.ts';

export interface EquationEditorBridge {
  readonly getGraphContext: () => GraphContextSnapshot;
  readonly getRows: () => string[];
  readonly getMode: () => '2d' | '3d';
  readonly insertRows: (rows: readonly string[]) => void;
  readonly replaceRows: (rows: readonly string[]) => void;
  readonly showNotice: (message: string) => void;
}

const NL_STARTER_PROMPTS: ReadonlyArray<{ readonly label: string; readonly prompt: string }> = [
  {
    label: 'Damped oscillator',
    prompt: 'Plot a damped harmonic oscillator with adjustable damping and frequency sliders plus its exponential envelope.',
  },
  {
    label: '3D saddle + plane',
    prompt: 'Plot a 3D hyperbolic paraboloid saddle surface z = x^2 - y^2 with an adjustable horizontal slicing plane.',
  },
  {
    label: 'Fourier square wave',
    prompt: 'Plot a Fourier series approximation of a square wave with an adjustable integer harmonic count slider N.',
  },
  {
    label: 'Pendulum phase portrait',
    prompt: 'Plot the phase portrait vector field of a damped pendulum with adjustable damping slider.',
  },
];

function formatRelativeTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.round(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(ms).toLocaleDateString();
}

/**
 * Renders inline markdown spans (`code`, **bold**) safely using DOM text nodes.
 */
function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'nimi-inline-code';
      code.textContent = token.slice(1, -1);
      parent.append(code);
    } else if (token.startsWith('**') && token.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      parent.append(strong);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

export function buildEquationCard(
  block: ValidatedEquationBlock,
  bridge: EquationEditorBridge,
): HTMLElement {
  const card = document.createElement('div');
  card.className = 'nimi-eq-card';

  const header = document.createElement('div');
  header.className = 'nimi-eq-card-head';

  const badge = document.createElement('span');
  badge.className = block.errors.length === 0 ? 'nimi-eq-badge is-valid' : 'nimi-eq-badge is-warn';
  if (block.errors.length === 0) {
    badge.textContent = `✓ ${block.validCount} plottable row${block.validCount === 1 ? '' : 's'}`;
  } else {
    badge.textContent = `${block.validCount}/${block.rows.length} valid · ${block.errors.length} warning${block.errors.length === 1 ? '' : 's'}`;
  }

  const actions = document.createElement('div');
  actions.className = 'nimi-eq-card-actions';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'nimi-btn nimi-btn-subtle';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', () => {
    const text = block.rows.join('\n');
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      void navigator.clipboard
        .writeText(text)
        .then(() => bridge.showNotice(`Copied ${block.rows.length} equation row${block.rows.length === 1 ? '' : 's'}.`))
        .catch(() => bridge.showNotice('Select and copy the equation rows from the card above.'));
    } else {
      bridge.showNotice('Select and copy the equation rows from the card above.');
    }
  });

  const insertBtn = document.createElement('button');
  insertBtn.type = 'button';
  insertBtn.className = 'nimi-btn nimi-btn-primary';
  insertBtn.dataset.nimiAction = 'insert';
  insertBtn.textContent = 'Insert into Graph';

  const replaceBtn = document.createElement('button');
  replaceBtn.type = 'button';
  replaceBtn.className = 'nimi-btn nimi-btn-subtle';
  replaceBtn.dataset.nimiAction = 'replace';
  replaceBtn.textContent = 'Replace Graph';

  actions.append(copyBtn, insertBtn, replaceBtn);
  header.append(badge, actions);

  const pre = document.createElement('pre');
  pre.className = 'nimi-eq-code';
  pre.textContent = block.rows.join('\n');

  const confirmBox = document.createElement('div');
  confirmBox.className = 'nimi-eq-confirm';
  confirmBox.setAttribute('role', 'region');
  confirmBox.setAttribute('aria-live', 'polite');
  confirmBox.hidden = true;

  const confirmMsg = document.createElement('p');
  confirmMsg.className = 'nimi-eq-confirm-msg';

  const confirmActions = document.createElement('div');
  confirmActions.className = 'nimi-eq-confirm-actions';

  const confirmApplyBtn = document.createElement('button');
  confirmApplyBtn.type = 'button';
  confirmApplyBtn.dataset.nimiConfirm = 'apply';
  confirmApplyBtn.className = 'nimi-btn nimi-btn-primary';

  const confirmCancelBtn = document.createElement('button');
  confirmCancelBtn.type = 'button';
  confirmCancelBtn.dataset.nimiConfirm = 'cancel';
  confirmCancelBtn.className = 'nimi-btn nimi-btn-subtle';
  confirmCancelBtn.textContent = 'Cancel';

  confirmActions.append(confirmApplyBtn, confirmCancelBtn);
  confirmBox.append(confirmMsg, confirmActions);

  let pendingAction: 'insert' | 'replace' | null = null;

  const closeConfirm = () => {
    pendingAction = null;
    confirmBox.hidden = true;
    confirmBox.removeAttribute('data-pending-action');
  };

  const requestConfirm = (action: 'insert' | 'replace') => {
    pendingAction = action;
    confirmBox.hidden = false;
    confirmBox.setAttribute('data-pending-action', action);

    const incomingLabel = `${block.rows.length} AI-generated row${block.rows.length === 1 ? '' : 's'}`;
    const warningSuffix =
      block.errors.length > 0
        ? ` Includes ${block.errors.length} syntax warning${block.errors.length === 1 ? '' : 's'}.`
        : '';

    if (action === 'insert') {
      confirmMsg.textContent = `Append ${incomingLabel} to the formula editor?${warningSuffix}`;
      confirmApplyBtn.textContent = 'Confirm Insert';
      confirmApplyBtn.className = 'nimi-btn nimi-btn-primary';
    } else {
      const existingCount = bridge.getRows().filter(r => r.trim().length > 0).length;
      confirmMsg.textContent =
        existingCount > 0
          ? `Overwrite ${existingCount} existing row${existingCount === 1 ? '' : 's'} in the formula editor with ${incomingLabel}?${warningSuffix}`
          : `Load ${incomingLabel} into the formula editor?${warningSuffix}`;
      confirmApplyBtn.textContent = 'Confirm Replace';
      confirmApplyBtn.className = 'nimi-btn nimi-btn-danger';
    }
    confirmApplyBtn.focus();
  };

  insertBtn.addEventListener('click', () => requestConfirm('insert'));
  replaceBtn.addEventListener('click', () => requestConfirm('replace'));
  confirmCancelBtn.addEventListener('click', closeConfirm);
  confirmApplyBtn.addEventListener('click', () => {
    const action = pendingAction;
    closeConfirm();
    if (action === 'insert') {
      bridge.insertRows(block.rows);
      bridge.showNotice(`Inserted ${block.rows.length} equation row${block.rows.length === 1 ? '' : 's'} into graph.`);
    } else if (action === 'replace') {
      bridge.replaceRows(block.rows);
      bridge.showNotice(`Replaced graph with ${block.rows.length} equation row${block.rows.length === 1 ? '' : 's'}.`);
    }
  });

  card.append(header, pre);

  if (block.errors.length > 0) {
    const warnList = document.createElement('div');
    warnList.className = 'nimi-eq-warnings';
    for (const err of block.errors.slice(0, 3)) {
      const line = document.createElement('div');
      line.textContent = `${err.row}: ${err.error}`;
      warnList.append(line);
    }
    card.append(warnList);
  }

  card.append(confirmBox);
  return card;
}

/**
 * Safely renders tutor Markdown output, upgrading fenced equation blocks into
 * validated one-click Insert/Replace cards once complete (or live code preview while streaming).
 */
function renderTutorMarkdown(
  container: HTMLElement,
  markdown: string,
  validatedBlocks: readonly ValidatedEquationBlock[] | null,
  bridge: EquationEditorBridge,
): void {
  container.textContent = '';
  if (!markdown.trim()) return;

  const fenceSplit = /(```[a-zA-Z0-9_-]*\r?\n[\s\S]*?```)/g;
  const segments = markdown.split(fenceSplit);
  let blockCursor = 0;

  for (const segment of segments) {
    if (!segment) continue;
    const fenceMatch = /^```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```$/.exec(segment);
    if (fenceMatch) {
      const lang = (fenceMatch[1] ?? '').toLowerCase();
      const body = (fenceMatch[2] ?? '').trim();
      const isEqFence = !lang || ['equation', 'eq', 'equations', 'math', 'txt', 'text', 'plaintext'].includes(lang);
      if (isEqFence && validatedBlocks && blockCursor < validatedBlocks.length) {
        container.append(buildEquationCard(validatedBlocks[blockCursor++], bridge));
      } else {
        const pre = document.createElement('pre');
        pre.className = 'nimi-eq-code';
        pre.textContent = body;
        container.append(pre);
      }
      continue;
    }

    const lines = segment.split(/\r?\n/);
    let listEl: HTMLUListElement | null = null;
    const flushList = () => {
      if (listEl) {
        container.append(listEl);
        listEl = null;
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        flushList();
        continue;
      }
      const headingMatch = /^#{1,4}\s+(.+)$/.exec(line);
      if (headingMatch) {
        flushList();
        const h = document.createElement('h4');
        h.className = 'nimi-md-heading';
        appendInlineMarkdown(h, headingMatch[1]);
        container.append(h);
        continue;
      }
      const bulletMatch = /^(?:[-*•]|\d+[.)])\s+(.+)$/.exec(line);
      if (bulletMatch) {
        if (!listEl) {
          listEl = document.createElement('ul');
          listEl.className = 'nimi-md-list';
        }
        const li = document.createElement('li');
        appendInlineMarkdown(li, bulletMatch[1]);
        listEl.append(li);
        continue;
      }
      flushList();
      const p = document.createElement('p');
      p.className = 'nimi-md-para';
      appendInlineMarkdown(p, line);
      container.append(p);
    }
    flushList();
  }
}

export function initNimiPanels(bridge: EquationEditorBridge): {
  readonly notifyDocumentEdited: () => void;
  readonly refreshContextPreview: () => void;
} {
  initNimiLifecycle();

  const eqPanel = document.getElementById('panel');
  const tutorToggle = document.getElementById('nimi-tutor-toggle') as HTMLButtonElement | null;
  const worksheetsToggle = document.getElementById('nimi-worksheets-toggle') as HTMLButtonElement | null;

  let activeDrawer: 'tutor' | 'worksheets' | null = null;
  let tutorMode: TutorMode = 'nl-to-eq';
  let tutorAbort: AbortController | null = null;
  let tutorRawText = '';
  let tutorValidatedBlocks: ValidatedEquationBlock[] | null = null;

  let activeWorksheetId: string | null = null;
  let activeWorksheetTitle = '';
  let worksheetItems: readonly WorksheetMeta[] = [];
  let worksheetsLoading = false;
  let sessionEpoch = 0;
  let worksheetFetchSeq = 0;

  // --- Build collapsible AI Math Tutor drawer ---
  const tutorDrawer = document.createElement('section');
  tutorDrawer.id = 'nimi-tutor-drawer';
  tutorDrawer.className = 'nimi-drawer';
  tutorDrawer.hidden = true;
  tutorDrawer.setAttribute('aria-label', 'Nimi AI Math Tutor');

  const tutorHead = document.createElement('header');
  tutorHead.className = 'nimi-drawer-head';

  const tutorTitleWrap = document.createElement('div');
  tutorTitleWrap.className = 'nimi-drawer-title-wrap';
  const tutorTitle = document.createElement('h2');
  tutorTitle.className = 'nimi-drawer-title';
  tutorTitle.textContent = 'AI Math Tutor';

  const modelPill = document.createElement('nimi-model-pill');
  modelPill.setAttribute('slot-id', TUTOR_SLOT_ID);
  tutorTitleWrap.append(tutorTitle, modelPill);

  const tutorCloseBtn = document.createElement('button');
  tutorCloseBtn.type = 'button';
  tutorCloseBtn.className = 'nimi-icon-btn';
  tutorCloseBtn.setAttribute('aria-label', 'Close AI Math Tutor');
  tutorCloseBtn.textContent = '×';
  tutorHead.append(tutorTitleWrap, tutorCloseBtn);

  const modeTabs = document.createElement('div');
  modeTabs.className = 'nimi-tabs';
  modeTabs.setAttribute('role', 'tablist');

  const tabNl = document.createElement('button');
  tabNl.type = 'button';
  tabNl.className = 'nimi-tab is-active';
  tabNl.setAttribute('role', 'tab');
  tabNl.setAttribute('aria-selected', 'true');
  tabNl.textContent = 'Describe → Graph';

  const tabExplain = document.createElement('button');
  tabExplain.type = 'button';
  tabExplain.className = 'nimi-tab';
  tabExplain.setAttribute('role', 'tab');
  tabExplain.setAttribute('aria-selected', 'false');
  tabExplain.textContent = 'Explain Graph';
  modeTabs.append(tabNl, tabExplain);

  const tutorBody = document.createElement('div');
  tutorBody.className = 'nimi-drawer-body';

  const graphSummaryEl = document.createElement('div');
  graphSummaryEl.className = 'nimi-context-bar';
  graphSummaryEl.hidden = true;

  const chipsWrap = document.createElement('div');
  chipsWrap.className = 'nimi-chips';

  const promptInput = document.createElement('textarea');
  promptInput.id = 'nimi-tutor-prompt';
  promptInput.className = 'nimi-textarea';
  promptInput.rows = 3;
  promptInput.placeholder = 'Describe a curve, 3D surface, ODE, or physics system…';
  promptInput.setAttribute('aria-label', 'Ask AI Math Tutor');

  const tutorActionsRow = document.createElement('div');
  tutorActionsRow.className = 'nimi-actions-row';

  const runTutorBtn = document.createElement('button');
  runTutorBtn.id = 'nimi-tutor-submit';
  runTutorBtn.type = 'button';
  runTutorBtn.className = 'nimi-btn nimi-btn-primary';
  runTutorBtn.textContent = 'Generate Equations';

  const stopTutorBtn = document.createElement('button');
  stopTutorBtn.id = 'nimi-tutor-stop';
  stopTutorBtn.type = 'button';
  stopTutorBtn.className = 'nimi-btn nimi-btn-danger';
  stopTutorBtn.textContent = 'Stop';
  stopTutorBtn.hidden = true;

  const clearTutorBtn = document.createElement('button');
  clearTutorBtn.type = 'button';
  clearTutorBtn.className = 'nimi-btn nimi-btn-subtle';
  clearTutorBtn.textContent = 'Clear';
  clearTutorBtn.hidden = true;

  tutorActionsRow.append(runTutorBtn, stopTutorBtn, clearTutorBtn);

  const tutorStatusEl = document.createElement('div');
  tutorStatusEl.className = 'nimi-status';
  tutorStatusEl.setAttribute('role', 'status');
  tutorStatusEl.hidden = true;

  const tutorOutputEl = document.createElement('div');
  tutorOutputEl.id = 'nimi-tutor-output';
  tutorOutputEl.className = 'nimi-output';
  tutorOutputEl.hidden = true;

  tutorBody.append(graphSummaryEl, chipsWrap, promptInput, tutorActionsRow, tutorStatusEl, tutorOutputEl);
  tutorDrawer.append(tutorHead, modeTabs, tutorBody);

  // --- Build collapsible Nimi PC Worksheets drawer ---
  const wsDrawer = document.createElement('section');
  wsDrawer.id = 'nimi-worksheets-drawer';
  wsDrawer.className = 'nimi-drawer';
  wsDrawer.hidden = true;
  wsDrawer.setAttribute('aria-label', 'Nimi PC Saved Worksheets');

  const wsHead = document.createElement('header');
  wsHead.className = 'nimi-drawer-head';

  const wsTitle = document.createElement('h2');
  wsTitle.className = 'nimi-drawer-title';
  wsTitle.textContent = 'Nimi PC Worksheets';

  const wsHeadBtns = document.createElement('div');
  wsHeadBtns.className = 'nimi-head-btns';

  const wsRefreshBtn = document.createElement('button');
  wsRefreshBtn.type = 'button';
  wsRefreshBtn.className = 'nimi-icon-btn';
  wsRefreshBtn.title = 'Refresh worksheets';
  wsRefreshBtn.setAttribute('aria-label', 'Refresh worksheets');
  wsRefreshBtn.textContent = '↻';

  const wsCloseBtn = document.createElement('button');
  wsCloseBtn.type = 'button';
  wsCloseBtn.className = 'nimi-icon-btn';
  wsCloseBtn.setAttribute('aria-label', 'Close Worksheets');
  wsCloseBtn.textContent = '×';

  wsHeadBtns.append(wsRefreshBtn, wsCloseBtn);
  wsHead.append(wsTitle, wsHeadBtns);

  const wsBody = document.createElement('div');
  wsBody.className = 'nimi-drawer-body';

  const wsSaveForm = document.createElement('form');
  wsSaveForm.className = 'nimi-ws-save-form';

  const wsTitleInput = document.createElement('input');
  wsTitleInput.id = 'nimi-worksheet-title';
  wsTitleInput.type = 'text';
  wsTitleInput.className = 'nimi-input';
  wsTitleInput.placeholder = 'Worksheet name (e.g. Damped Oscillator)';
  wsTitleInput.setAttribute('aria-label', 'Worksheet name');
  wsTitleInput.maxLength = 80;

  const wsSaveBtn = document.createElement('button');
  wsSaveBtn.id = 'nimi-worksheet-save';
  wsSaveBtn.type = 'submit';
  wsSaveBtn.className = 'nimi-btn nimi-btn-primary';
  wsSaveBtn.textContent = 'Save to Nimi PC';

  const wsSaveNewBtn = document.createElement('button');
  wsSaveNewBtn.type = 'button';
  wsSaveNewBtn.className = 'nimi-btn nimi-btn-subtle';
  wsSaveNewBtn.textContent = 'Save as New';
  wsSaveNewBtn.hidden = true;

  const wsSaveRow = document.createElement('div');
  wsSaveRow.className = 'nimi-actions-row';
  wsSaveRow.append(wsSaveBtn, wsSaveNewBtn);
  wsSaveForm.append(wsTitleInput, wsSaveRow);

  const wsStatusEl = document.createElement('div');
  wsStatusEl.className = 'nimi-status';
  wsStatusEl.setAttribute('role', 'status');
  wsStatusEl.hidden = true;

  const wsListEl = document.createElement('div');
  wsListEl.id = 'nimi-worksheets-list';
  wsListEl.className = 'nimi-ws-list';

  wsBody.append(wsSaveForm, wsStatusEl, wsListEl);
  wsDrawer.append(wsHead, wsBody);

  document.body.append(tutorDrawer, wsDrawer);

  // Keep keyboard typing inside drawers isolated from canvas/global shortcuts.
  for (const drawer of [tutorDrawer, wsDrawer]) {
    drawer.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeDrawers();
        return;
      }
      e.stopPropagation();
    });
  }

  function positionDrawers(): void {
    const target = activeDrawer === 'tutor' ? tutorDrawer : activeDrawer === 'worksheets' ? wsDrawer : null;
    if (!target || target.hidden) return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const panelRect = eqPanel?.getBoundingClientRect();
    const drawerWidth = Math.min(390, Math.max(280, vw - 76));
    target.style.width = `${drawerWidth}px`;
    target.style.maxHeight = `${Math.max(240, vh - 24)}px`;

    // Right margin leaves space for `<nimi-shell>`'s right-edge handle.
    const safeRightMargin = 56;
    const gap = 12;

    if (panelRect && panelRect.width > 0 && !eqPanel?.classList.contains('is-parked')) {
      const rightOfPanel = panelRect.right + gap;
      if (rightOfPanel + drawerWidth <= vw - safeRightMargin) {
        target.style.left = `${Math.round(rightOfPanel)}px`;
        target.style.right = 'auto';
        target.style.top = `${Math.max(12, Math.round(panelRect.top))}px`;
        return;
      }
      const leftOfPanel = panelRect.left - gap - drawerWidth;
      if (leftOfPanel >= 12) {
        target.style.left = `${Math.round(leftOfPanel)}px`;
        target.style.right = 'auto';
        target.style.top = `${Math.max(12, Math.round(panelRect.top))}px`;
        return;
      }
    }

    target.style.left = 'auto';
    target.style.right = `${safeRightMargin}px`;
    target.style.top = '12px';
  }

  function setStatus(el: HTMLElement, text: string, tone: 'info' | 'warn' | 'error' | 'ok' = 'info'): void {
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'nimi-status';
      return;
    }
    el.hidden = false;
    el.textContent = text;
    el.className = `nimi-status is-${tone}`;
  }

  function syncTutorModeUI(): void {
    tabNl.classList.toggle('is-active', tutorMode === 'nl-to-eq');
    tabNl.setAttribute('aria-selected', String(tutorMode === 'nl-to-eq'));
    tabExplain.classList.toggle('is-active', tutorMode === 'explain');
    tabExplain.setAttribute('aria-selected', String(tutorMode === 'explain'));

    chipsWrap.textContent = '';
    if (tutorMode === 'nl-to-eq') {
      graphSummaryEl.hidden = true;
      promptInput.placeholder = 'Describe a curve, 3D surface, slider system, ODE, or physics model…';
      runTutorBtn.textContent = 'Generate Equations';
      for (const starter of NL_STARTER_PROMPTS) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'nimi-chip';
        chip.textContent = starter.label;
        chip.addEventListener('click', () => {
          promptInput.value = starter.prompt;
          promptInput.focus();
        });
        chipsWrap.append(chip);
      }
    } else {
      refreshContextPreview();
      promptInput.placeholder = 'Optional follow-up question (leave blank to explain the entire graph)…';
      runTutorBtn.textContent = 'Explain Current Graph';
      const ctx = bridge.getGraphContext();
      const hasErrors = ctx.rows.some(r => Boolean(r.error));
      const explainPrompts: Array<{ label: string; prompt: string }> = [
        {
          label: 'Full walkthrough',
          prompt: 'Explain each plotted row, its visual geometry, domain/asymptotes, and mathematical meaning.',
        },
        {
          label: 'Derivatives & extrema',
          prompt:
            'Explain the derivatives, critical points, and behavior of the plotted functions, and provide an equation block to overlay the derivative or tangent line.',
        },
        {
          label: 'Suggest sliders',
          prompt:
            'Suggest an interactive parameterized version of this graph with adjustable sliders and explain what each parameter controls.',
        },
      ];
      if (hasErrors) {
        explainPrompts.unshift({
          label: 'Fix syntax errors',
          prompt: 'Diagnose and fix all compiler errors in the current equations, returning the corrected rows in an equation block.',
        });
      }
      for (const item of explainPrompts) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'nimi-chip';
        chip.textContent = item.label;
        chip.addEventListener('click', () => {
          promptInput.value = item.prompt;
          void runTutor();
        });
        chipsWrap.append(chip);
      }
    }
  }

  function refreshContextPreview(): void {
    if (tutorMode !== 'explain') {
      graphSummaryEl.hidden = true;
      return;
    }
    const ctx = bridge.getGraphContext();
    const activeRows = ctx.rows.filter(r => r.text.trim().length > 0);
    const errCount = activeRows.filter(r => Boolean(r.error)).length;
    graphSummaryEl.hidden = false;
    graphSummaryEl.textContent = activeRows.length
      ? `Reading live ${ctx.mode.toUpperCase()} graph · ${activeRows.length} row${activeRows.length === 1 ? '' : 's'}${errCount ? ` · ${errCount} error${errCount === 1 ? '' : 's'}` : ''}`
      : 'Canvas is empty — enter equations in the panel or switch to Describe → Graph.';
  }

  function setTutorStreaming(streaming: boolean): void {
    runTutorBtn.hidden = streaming;
    stopTutorBtn.hidden = !streaming;
    promptInput.disabled = streaming;
    clearTutorBtn.hidden = streaming || !tutorRawText;
  }

  async function runTutor(): Promise<void> {
    if (tutorAbort) return;

    const prompt = promptInput.value.trim();
    if (tutorMode === 'nl-to-eq' && !prompt) {
      setStatus(tutorStatusEl, 'Describe what you would like to graph, or pick a starter above.', 'warn');
      promptInput.focus();
      return;
    }

    const runEpoch = sessionEpoch;
    const controller = new AbortController();
    tutorAbort = controller;
    tutorRawText = '';
    tutorValidatedBlocks = null;
    tutorOutputEl.hidden = false;
    tutorOutputEl.textContent = '';
    const session = getNimiSessionState();
    if (session.connected && isTutorSlotReady()) {
      setStatus(tutorStatusEl, 'Streaming from Nimi AI Tutor…', 'info');
    } else {
      setStatus(tutorStatusEl, '', 'info');
    }
    setTutorStreaming(true);

    try {
      const result = await streamTutorTurn({
        mode: tutorMode,
        prompt,
        graph: bridge.getGraphContext(),
        signal: controller.signal,
        onDelta: delta => {
          if (sessionEpoch !== runEpoch || tutorAbort !== controller || controller.signal.aborted) {
            return;
          }
          if (tutorStatusEl.hidden) {
            setStatus(tutorStatusEl, 'Streaming from Nimi AI Tutor…', 'info');
          }
          tutorRawText += delta;
          renderTutorMarkdown(tutorOutputEl, tutorRawText, null, bridge);
        },
      });

      if (sessionEpoch !== runEpoch || tutorAbort !== controller) {
        return;
      }

      if (!result.ok) {
        if ('blocked' in result && result.blocked) {
          // `<nimi-shell>` slides out Nimi Center with contextual guidance; return silently.
          if (!tutorRawText) tutorOutputEl.hidden = true;
          setStatus(tutorStatusEl, '', 'info');
          return;
        }
        if ('cancelled' in result && result.cancelled) {
          if (tutorRawText) {
            tutorValidatedBlocks = extractAndValidateEquations(tutorRawText);
            renderTutorMarkdown(tutorOutputEl, tutorRawText, tutorValidatedBlocks, bridge);
          } else {
            tutorOutputEl.hidden = true;
          }
          setStatus(tutorStatusEl, 'Generation stopped.', 'info');
          return;
        }
      } else {
        tutorRawText = result.text;
        tutorValidatedBlocks = [...result.equationBlocks];
        renderTutorMarkdown(tutorOutputEl, tutorRawText, tutorValidatedBlocks, bridge);
        const count = tutorValidatedBlocks.length;
        setStatus(
          tutorStatusEl,
          count > 0
            ? `Ready — ${count} equation block${count === 1 ? '' : 's'} validated with Equation.io's compiler.`
            : 'Tutor response complete.',
          'ok',
        );
      }
    } catch (error) {
      if (sessionEpoch !== runEpoch || tutorAbort !== controller) {
        return;
      }
      const msg = error instanceof Error ? error.message : String(error);
      if (tutorRawText) {
        tutorValidatedBlocks = extractAndValidateEquations(tutorRawText);
        renderTutorMarkdown(tutorOutputEl, tutorRawText, tutorValidatedBlocks, bridge);
      }
      setStatus(tutorStatusEl, msg, 'error');
    } finally {
      if (tutorAbort === controller) {
        tutorAbort = null;
        setTutorStreaming(false);
      }
    }
  }

  function renderWorksheetsList(): void {
    const state = getNimiSessionState();
    wsSaveNewBtn.hidden = !activeWorksheetId;
    wsSaveBtn.textContent = activeWorksheetId ? 'Update Worksheet' : 'Save to Nimi PC';
    wsListEl.textContent = '';

    if (worksheetsLoading) {
      const loading = document.createElement('div');
      loading.className = 'nimi-ws-empty';
      loading.textContent = 'Loading worksheets…';
      wsListEl.append(loading);
      return;
    }

    if (worksheetItems.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'nimi-ws-empty';
      if (!state.connected) {
        const p = document.createElement('p');
        p.textContent = 'Save the current graph above, or open saved worksheets from your Nimi PC.';
        const loadBtn = document.createElement('button');
        loadBtn.id = 'nimi-worksheets-load';
        loadBtn.type = 'button';
        loadBtn.className = 'nimi-btn nimi-btn-subtle';
        loadBtn.textContent = 'Load Saved Worksheets';
        loadBtn.addEventListener('click', () => {
          void connectAndRefreshWorksheets();
        });
        empty.append(p, loadBtn);
      } else {
        empty.textContent = 'No saved worksheets yet. Name the current graph above and click Save to Nimi PC.';
      }
      wsListEl.append(empty);
      return;
    }

    for (const item of worksheetItems) {
      const card = document.createElement('div');
      card.className = item.id === activeWorksheetId ? 'nimi-ws-item is-active' : 'nimi-ws-item';

      const main = document.createElement('div');
      main.className = 'nimi-ws-item-main';

      const nameEl = document.createElement('div');
      nameEl.className = 'nimi-ws-item-title';
      nameEl.textContent = item.title;

      const metaEl = document.createElement('div');
      metaEl.className = 'nimi-ws-item-meta';
      const rel = formatRelativeTime(item.updatedAt);
      metaEl.textContent = `${item.mode.toUpperCase()} · ${item.rowCount} row${item.rowCount === 1 ? '' : 's'}${rel ? ` · ${rel}` : ''}`;

      main.append(nameEl, metaEl);
      if (item.preview) {
        const previewEl = document.createElement('code');
        previewEl.className = 'nimi-ws-item-preview';
        previewEl.textContent = item.preview;
        main.append(previewEl);
      }

      const actions = document.createElement('div');
      actions.className = 'nimi-ws-item-actions';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'nimi-btn nimi-btn-subtle';
      openBtn.textContent = 'Open';
      openBtn.addEventListener('click', () => {
        void (async () => {
          const opEpoch = sessionEpoch;
          try {
            const res = await loadWorksheetFromNimiPc(item.id);
            if (sessionEpoch !== opEpoch) return;
            if (res.status === 'loaded') {
              activeWorksheetId = res.worksheet.id;
              activeWorksheetTitle = res.worksheet.title;
              wsTitleInput.value = res.worksheet.title;
              bridge.replaceRows(res.worksheet.rows);
              setStatus(wsStatusEl, `Opened "${res.worksheet.title}" from Nimi PC.`, 'ok');
              renderWorksheetsList();
            } else if (res.status === 'not-found') {
              setStatus(wsStatusEl, 'Worksheet was not found on Nimi PC.', 'warn');
              await refreshWorksheetsPassive();
            } else {
              setStatus(wsStatusEl, '', 'info');
            }
          } catch (error) {
            if (sessionEpoch !== opEpoch) return;
            setStatus(wsStatusEl, error instanceof Error ? error.message : String(error), 'error');
          }
        })();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'nimi-icon-btn nimi-ws-del';
      delBtn.setAttribute('aria-label', `Delete ${item.title}`);
      delBtn.title = `Delete ${item.title}`;
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', () => {
        void (async () => {
          const opEpoch = sessionEpoch;
          try {
            const res = await deleteWorksheetFromNimiPc(item.id);
            if (sessionEpoch !== opEpoch) return;
            if (res.status === 'deleted') {
              if (activeWorksheetId === item.id) {
                activeWorksheetId = null;
                activeWorksheetTitle = '';
              }
              setStatus(wsStatusEl, `Deleted "${item.title}" from Nimi PC.`, 'info');
              await refreshWorksheetsPassive();
            } else {
              setStatus(wsStatusEl, '', 'info');
            }
          } catch (error) {
            if (sessionEpoch !== opEpoch) return;
            setStatus(wsStatusEl, error instanceof Error ? error.message : String(error), 'error');
          }
        })();
      });

      actions.append(openBtn, delBtn);
      card.append(main, actions);
      wsListEl.append(card);
    }
  }

  async function refreshWorksheetsPassive(): Promise<void> {
    const opEpoch = sessionEpoch;
    const fetchSeq = ++worksheetFetchSeq;
    worksheetsLoading = true;
    renderWorksheetsList();
    try {
      const res = await listWorksheetsPassive();
      if (sessionEpoch !== opEpoch || worksheetFetchSeq !== fetchSeq) return;
      worksheetItems = res.items;
    } catch (error) {
      if (sessionEpoch !== opEpoch || worksheetFetchSeq !== fetchSeq) return;
      setStatus(wsStatusEl, error instanceof Error ? error.message : String(error), 'error');
    } finally {
      if (sessionEpoch === opEpoch && worksheetFetchSeq === fetchSeq) {
        worksheetsLoading = false;
        renderWorksheetsList();
      }
    }
  }

  async function connectAndRefreshWorksheets(): Promise<void> {
    const opEpoch = sessionEpoch;
    const fetchSeq = ++worksheetFetchSeq;
    worksheetsLoading = true;
    setStatus(wsStatusEl, '', 'info');
    renderWorksheetsList();
    try {
      const res = await connectAndListWorksheets();
      if (sessionEpoch !== opEpoch || worksheetFetchSeq !== fetchSeq) return;
      if (res.status === 'connected') {
        worksheetItems = res.items;
      } else {
        setStatus(wsStatusEl, '', 'info');
      }
    } catch (error) {
      if (sessionEpoch !== opEpoch || worksheetFetchSeq !== fetchSeq) return;
      setStatus(wsStatusEl, error instanceof Error ? error.message : String(error), 'error');
    } finally {
      if (sessionEpoch === opEpoch && worksheetFetchSeq === fetchSeq) {
        worksheetsLoading = false;
        renderWorksheetsList();
      }
    }
  }

  async function handleSaveWorksheet(asNew: boolean): Promise<void> {
    const rows = bridge.getRows().filter(r => r.trim().length > 0);
    if (rows.length === 0) {
      setStatus(wsStatusEl, 'Add at least one equation before saving.', 'warn');
      return;
    }

    const firstHeading = rows.find(r => r.trim().startsWith('#'))?.replace(/^#+\s*/, '').trim();
    const title = wsTitleInput.value.trim() || firstHeading || activeWorksheetTitle || 'Untitled Graph';

    if (getNimiSessionState().connected) {
      setStatus(wsStatusEl, 'Saving to Nimi PC…', 'info');
    } else {
      setStatus(wsStatusEl, '', 'info');
    }
    wsSaveBtn.disabled = true;
    wsSaveNewBtn.disabled = true;
    const opEpoch = sessionEpoch;

    try {
      const res = await saveWorksheetToNimiPc({
        ...(activeWorksheetId && !asNew ? { id: activeWorksheetId } : {}),
        title,
        rows,
        mode: bridge.getMode(),
      });
      if (sessionEpoch !== opEpoch) return;

      if (res.status === 'saved') {
        activeWorksheetId = res.meta.id;
        activeWorksheetTitle = res.meta.title;
        wsTitleInput.value = res.meta.title;
        setStatus(wsStatusEl, `Saved "${res.meta.title}" to Nimi PC.`, 'ok');
        bridge.showNotice(`Saved worksheet "${res.meta.title}" to Nimi PC.`);
        await refreshWorksheetsPassive();
      } else {
        setStatus(wsStatusEl, '', 'info');
      }
    } catch (error) {
      if (sessionEpoch !== opEpoch) return;
      setStatus(wsStatusEl, error instanceof Error ? error.message : String(error), 'error');
    } finally {
      wsSaveBtn.disabled = false;
      wsSaveNewBtn.disabled = false;
    }
  }

  function closeDrawers(): void {
    activeDrawer = null;
    tutorDrawer.hidden = true;
    wsDrawer.hidden = true;
    tutorToggle?.setAttribute('aria-expanded', 'false');
    tutorToggle?.classList.remove('is-active');
    worksheetsToggle?.setAttribute('aria-expanded', 'false');
    worksheetsToggle?.classList.remove('is-active');
  }

  function toggleDrawer(which: 'tutor' | 'worksheets'): void {
    if (activeDrawer === which) {
      closeDrawers();
      return;
    }
    closeDrawers();
    activeDrawer = which;
    if (which === 'tutor') {
      tutorDrawer.hidden = false;
      tutorToggle?.setAttribute('aria-expanded', 'true');
      tutorToggle?.classList.add('is-active');
      syncTutorModeUI();
      positionDrawers();
      promptInput.focus();
    } else {
      wsDrawer.hidden = false;
      worksheetsToggle?.setAttribute('aria-expanded', 'true');
      worksheetsToggle?.classList.add('is-active');
      if (!wsTitleInput.value.trim()) {
        const heading = bridge
          .getRows()
          .find(r => r.trim().startsWith('#'))
          ?.replace(/^#+\s*/, '')
          .trim();
        if (heading) wsTitleInput.value = heading.slice(0, 60);
      }
      positionDrawers();
      void refreshWorksheetsPassive();
    }
  }

  // --- Wire UI events ---
  tutorToggle?.addEventListener('click', () => toggleDrawer('tutor'));
  worksheetsToggle?.addEventListener('click', () => toggleDrawer('worksheets'));
  tutorCloseBtn.addEventListener('click', closeDrawers);
  wsCloseBtn.addEventListener('click', closeDrawers);

  tabNl.addEventListener('click', () => {
    tutorMode = 'nl-to-eq';
    setStatus(tutorStatusEl, '', 'info');
    syncTutorModeUI();
  });
  tabExplain.addEventListener('click', () => {
    tutorMode = 'explain';
    setStatus(tutorStatusEl, '', 'info');
    syncTutorModeUI();
  });

  runTutorBtn.addEventListener('click', () => {
    void runTutor();
  });
  stopTutorBtn.addEventListener('click', () => {
    tutorAbort?.abort('user-stop');
  });
  clearTutorBtn.addEventListener('click', () => {
    tutorRawText = '';
    tutorValidatedBlocks = null;
    tutorOutputEl.textContent = '';
    tutorOutputEl.hidden = true;
    clearTutorBtn.hidden = true;
    setStatus(tutorStatusEl, '', 'info');
  });

  promptInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void runTutor();
    }
  });

  wsSaveForm.addEventListener('submit', e => {
    e.preventDefault();
    void handleSaveWorksheet(false);
  });
  wsSaveNewBtn.addEventListener('click', () => {
    void handleSaveWorksheet(true);
  });
  wsRefreshBtn.addEventListener('click', () => {
    if (getNimiSessionState().connected) void refreshWorksheetsPassive();
    else void connectAndRefreshWorksheets();
  });

  window.addEventListener('resize', positionDrawers);

  // React to Nimi session changes passively (never auto-opening Nimi Center).
  subscribeNimiSession(state => {
    if (activeDrawer === 'worksheets') {
      if (state.connected) void refreshWorksheetsPassive();
      else renderWorksheetsList();
    }
  });

  // Strict account/session cleanup on sign-out, revocation, or account switch.
  onNimiSessionCleared(reason => {
    sessionEpoch += 1;
    worksheetFetchSeq += 1;
    worksheetsLoading = false;
    tutorAbort?.abort(reason);
    tutorAbort = null;
    tutorRawText = '';
    tutorValidatedBlocks = null;
    tutorOutputEl.textContent = '';
    tutorOutputEl.hidden = true;
    setTutorStreaming(false);
    setStatus(tutorStatusEl, '', 'info');

    activeWorksheetId = null;
    activeWorksheetTitle = '';
    wsTitleInput.value = '';
    worksheetItems = [];
    setStatus(wsStatusEl, '', 'info');
    if (activeDrawer === 'worksheets') {
      renderWorksheetsList();
    }
  });

  return {
    notifyDocumentEdited: () => {
      if (activeDrawer === 'tutor' && tutorMode === 'explain') {
        refreshContextPreview();
      }
    },
    refreshContextPreview,
  };
}
