'use strict';

/*
 * FunTime Minesweeper
 * Standalone, no build, no imports — opens straight from file://.
 *
 * Layers:
 *   MinesweeperEngine — pure game logic, zero DOM. Knows nothing about how it's drawn.
 *   BoardView         — owns the DOM nodes for the grid, syncs them to engine state.
 *   Stopwatch         — elapsed-time tracking, decoupled from rendering.
 *   BestTimes         — localStorage persistence per difficulty.
 *   GameApp           — wires input → engine → view, owns the session lifecycle.
 */

/* ─────────────────────────── Engine ─────────────────────────── */

const GameStatus = Object.freeze({
  READY: 'ready',   // board built, mines not yet placed (first click pending)
  PLAYING: 'playing',
  WON: 'won',
  LOST: 'lost',
});

/**
 * Headless Minesweeper. Mines are placed lazily on the first reveal so the
 * opening click is always safe (the clicked cell and its 8 neighbours are
 * guaranteed mine-free — the "always cascade" variant).
 */
class MinesweeperEngine {
  constructor(rows, cols, mineCount) {
    if (mineCount >= rows * cols - 9) {
      throw new RangeError('mineCount leaves no room for a safe first click');
    }
    this.rows = rows;
    this.cols = cols;
    this.mineCount = mineCount;
    this.size = rows * cols;

    // Flat typed-ish arrays keyed by index = r * cols + c.
    this.mine = new Array(this.size).fill(false);
    this.revealed = new Array(this.size).fill(false);
    this.flagged = new Array(this.size).fill(false);
    this.adjacent = new Int8Array(this.size); // mine count in the 8-neighbourhood

    this.status = GameStatus.READY;
    this.flagsPlaced = 0;
    this.revealedCount = 0;
    this.detonatedIndex = -1; // the mine that ended the game, for the death animation
  }

  get minesRemaining() {
    return this.mineCount - this.flagsPlaced;
  }

  index(r, c) {
    return r * this.cols + c;
  }

  inBounds(r, c) {
    return r >= 0 && r < this.rows && c >= 0 && c < this.cols;
  }

  /** Yields the indices of the up-to-8 cells around (r, c). */
  *neighbours(r, c) {
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        const nr = r + dr;
        const nc = c + dc;
        if (this.inBounds(nr, nc)) yield this.index(nr, nc);
      }
    }
  }

  _placeMines(safeR, safeC) {
    const forbidden = new Set([this.index(safeR, safeC)]);
    for (const n of this.neighbours(safeR, safeC)) forbidden.add(n);

    const candidates = [];
    for (let i = 0; i < this.size; i++) {
      if (!forbidden.has(i)) candidates.push(i);
    }

    // Fisher-Yates partial shuffle: only the first mineCount slots need to settle.
    for (let i = 0; i < this.mineCount; i++) {
      const j = i + Math.floor(Math.random() * (candidates.length - i));
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
      this.mine[candidates[i]] = true;
    }

    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const i = this.index(r, c);
        if (this.mine[i]) continue;
        let count = 0;
        for (const n of this.neighbours(r, c)) if (this.mine[n]) count++;
        this.adjacent[i] = count;
      }
    }
  }

  /**
   * Primary action. On a hidden cell: reveal (with flood fill on zeros).
   * On an already-revealed numbered cell: treat as a chord.
   * Returns { status, revealed: number[] (flood order), detonated: index|-1 }.
   */
  reveal(r, c) {
    if (this.status === GameStatus.WON || this.status === GameStatus.LOST) {
      return { status: this.status, revealed: [], detonated: -1 };
    }
    const i = this.index(r, c);
    if (this.flagged[i]) return { status: this.status, revealed: [], detonated: -1 };

    if (this.revealed[i]) {
      return this.adjacent[i] > 0
        ? this.chord(r, c)
        : { status: this.status, revealed: [], detonated: -1 };
    }

    if (this.status === GameStatus.READY) {
      this._placeMines(r, c);
      this.status = GameStatus.PLAYING;
    }

    if (this.mine[i]) {
      this.detonatedIndex = i;
      this.status = GameStatus.LOST;
      return { status: this.status, revealed: [], detonated: i };
    }

    const opened = this._floodReveal(i);
    this._checkWin();
    return { status: this.status, revealed: opened, detonated: -1 };
  }

  /** Iterative flood fill — no recursion, safe on the largest board. */
  _floodReveal(start) {
    const opened = [];
    const stack = [start];
    while (stack.length > 0) {
      const i = stack.pop();
      if (this.revealed[i] || this.flagged[i]) continue;
      this.revealed[i] = true;
      this.revealedCount++;
      opened.push(i);
      if (this.adjacent[i] === 0) {
        const r = Math.floor(i / this.cols);
        const c = i % this.cols;
        for (const n of this.neighbours(r, c)) {
          if (!this.revealed[n] && !this.mine[n]) stack.push(n);
        }
      }
    }
    return opened;
  }

  /** Reveal unflagged neighbours of a satisfied number. Wrong flags detonate. */
  chord(r, c) {
    const i = this.index(r, c);
    if (!this.revealed[i] || this.adjacent[i] === 0) {
      return { status: this.status, revealed: [], detonated: -1 };
    }
    let flags = 0;
    for (const n of this.neighbours(r, c)) if (this.flagged[n]) flags++;
    if (flags !== this.adjacent[i]) {
      return { status: this.status, revealed: [], detonated: -1 };
    }

    const opened = [];
    for (const n of this.neighbours(r, c)) {
      if (this.flagged[n] || this.revealed[n]) continue;
      if (this.mine[n]) {
        this.detonatedIndex = n;
        this.status = GameStatus.LOST;
        return { status: this.status, revealed: opened, detonated: n };
      }
      opened.push(...this._floodReveal(n));
    }
    this._checkWin();
    return { status: this.status, revealed: opened, detonated: -1 };
  }

  /** Toggle a flag. Returns { index, flagged } or null if the action was a no-op. */
  toggleFlag(r, c) {
    if (this.status !== GameStatus.PLAYING && this.status !== GameStatus.READY) return null;
    const i = this.index(r, c);
    if (this.revealed[i]) return null;
    this.flagged[i] = !this.flagged[i];
    this.flagsPlaced += this.flagged[i] ? 1 : -1;
    return { index: i, flagged: this.flagged[i] };
  }

  _checkWin() {
    if (this.revealedCount === this.size - this.mineCount) {
      this.status = GameStatus.WON;
    }
  }

  /** On game end, expose the full mine map for the reveal animation. */
  endgameCells() {
    const mines = [];
    const wrongFlags = [];
    for (let i = 0; i < this.size; i++) {
      if (this.mine[i] && !this.flagged[i]) mines.push(i);
      if (!this.mine[i] && this.flagged[i]) wrongFlags.push(i);
    }
    return { mines, wrongFlags };
  }
}

/* ─────────────────────────── Stopwatch ─────────────────────────── */

class Stopwatch {
  constructor(onTick) {
    this._onTick = onTick;
    this._startedAt = 0;
    this._frozen = 0;
    this._timer = null;
  }

  start() {
    if (this._timer !== null) return;
    this._startedAt = performance.now();
    this._timer = setInterval(() => this._onTick(this.elapsed), 1000);
  }

  stop() {
    if (this._timer === null) return;
    this._frozen = this.elapsed;
    clearInterval(this._timer);
    this._timer = null;
  }

  reset() {
    this.stop();
    this._frozen = 0;
    this._startedAt = 0;
  }

  /** Whole elapsed seconds. */
  get elapsed() {
    if (this._timer === null) return this._frozen;
    return this._frozen + Math.floor((performance.now() - this._startedAt) / 1000);
  }
}

/* ─────────────────────────── Persistence ─────────────────────────── */

class BestTimes {
  constructor(storageKey = 'funtime-minesweeper:best') {
    this._key = storageKey;
    this._data = this._load();
  }

  _load() {
    try {
      return JSON.parse(localStorage.getItem(this._key) || '{}') || {};
    } catch {
      return {};
    }
  }

  get(difficultyId) {
    const v = this._data[difficultyId];
    return typeof v === 'number' ? v : null;
  }

  /** Returns true if this is a new record. */
  submit(difficultyId, seconds) {
    const current = this.get(difficultyId);
    if (current !== null && seconds >= current) return false;
    this._data[difficultyId] = seconds;
    try {
      localStorage.setItem(this._key, JSON.stringify(this._data));
    } catch {
      /* private mode / quota — degrade silently, the game still plays */
    }
    return true;
  }
}

/* ─────────────────────────── Difficulties ─────────────────────────── */

const DIFFICULTIES = Object.freeze({
  beginner: { id: 'beginner', label: 'НОВОБРАНЕЦ', sub: '9×9 · 12%', rows: 9, cols: 9, mines: 10 },
  fighter: { id: 'fighter', label: 'БОЕЦ', sub: '16×16 · 16%', rows: 16, cols: 16, mines: 40 },
  suicide: { id: 'suicide', label: 'СМЕРТНИК', sub: '16×30 · 21%', rows: 16, cols: 30, mines: 99 },
});

/* ─────────────────────────── View ─────────────────────────── */

const MAX_STAGGER = 22; // cap cascade delay so huge openings still feel instant
const DENSE_CELL_THRESHOLD = 300; // выше — поле «плотное»: гасим per-cell анимации/glow/blur ради FPS
const LONG_PRESS_MS = 320; // hold duration that places a flag on touch
const HAPTIC_MS = 15; // vibration pulse confirming a touch flag
const MOVE_SLOP = 10; // px of finger travel before a hold is treated as a scroll

class BoardView {
  constructor(rootEl, { onReveal, onFlag }) {
    this._root = rootEl;
    this._onReveal = onReveal;
    this._onFlag = onFlag;
    this._cells = [];
    this._cols = 0;
    this._rows = 0;
    this._focusIndex = 0; // roving-tabindex anchor

    this._longPressTimer = null;
    this._longPressFired = false;
    this._touchMoved = false;
    this._touchStartX = 0;
    this._touchStartY = 0;

    this._bindPointer();
    this._bindTouch();
    this._bindKeyboard();
  }

  build(rows, cols) {
    this._cols = cols;
    this._rows = rows;
    this._focusIndex = 0;
    this._cells = new Array(rows * cols);
    this._root.classList.remove('board--locked', 'board--detonated', 'board--cleared');
    this._root.style.setProperty('--cols', String(cols));
    this._root.style.setProperty('--rows', String(rows));

    // Плотное поле: гасим per-cell анимации/glow и frosted-blur панели (см. CSS .board--dense/.panel--flat)
    const dense = rows * cols > DENSE_CELL_THRESHOLD;
    this._root.classList.toggle('board--dense', dense);
    const panel = this._root.closest('.panel');
    if (panel) panel.classList.toggle('panel--flat', dense);

    const frag = document.createDocumentFragment();
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const cell = document.createElement('button');
        cell.type = 'button';
        cell.className = 'cell';
        cell.tabIndex = i === 0 ? 0 : -1; // roving tabindex — only one cell in the tab order
        cell.dataset.r = String(r);
        cell.dataset.c = String(c);
        cell.setAttribute('aria-label', 'закрытая клетка');
        this._cells[i] = cell;
        frag.appendChild(cell);
      }
    }
    this._root.replaceChildren(frag);
  }

  _bindPointer() {
    this._root.addEventListener('contextmenu', (e) => e.preventDefault());

    this._root.addEventListener('mousedown', (e) => {
      const cell = e.target.closest('.cell');
      if (!cell) return;
      const r = Number(cell.dataset.r);
      const c = Number(cell.dataset.c);
      this._setRoving(r * this._cols + c, false);
      if (e.button === 2) {
        e.preventDefault();
        this._onFlag(r, c);
      } else if (e.button === 0) {
        this._onReveal(r, c);
      }
    });
  }

  /** Touch: clean tap reveals, hold flags, finger travel past slop = scroll. */
  _bindTouch() {
    this._root.addEventListener('touchstart', (e) => {
      this._cancelLongPress();
      const cell = e.target.closest('.cell');
      if (!cell || e.touches.length !== 1) return;
      const t = e.touches[0];
      this._touchStartX = t.clientX;
      this._touchStartY = t.clientY;
      this._touchMoved = false;
      this._longPressFired = false;
      const r = Number(cell.dataset.r);
      const c = Number(cell.dataset.c);
      this._longPressTimer = setTimeout(() => {
        this._longPressFired = true;
        this._setRoving(r * this._cols + c, false);
        if (navigator.vibrate) navigator.vibrate(HAPTIC_MS);
        this._onFlag(r, c);
      }, LONG_PRESS_MS);
    }, { passive: true });

    this._root.addEventListener('touchmove', (e) => {
      const t = e.touches[0];
      if (!t) return;
      const moved = Math.hypot(t.clientX - this._touchStartX, t.clientY - this._touchStartY);
      if (moved > MOVE_SLOP) {
        this._touchMoved = true;
        this._cancelLongPress();
      }
    }, { passive: true });

    this._root.addEventListener('touchend', (e) => {
      this._cancelLongPress();
      const cell = e.target.closest('.cell');
      if (!cell) return;
      if (this._longPressFired) {
        e.preventDefault(); // подавить синтетический mousedown после удержания
        return;
      }
      if (this._touchMoved) return; // был скролл — клетку не вскрываем
      e.preventDefault(); // чистый тап — гасим синтетический клик, вскрываем сами
      const r = Number(cell.dataset.r);
      const c = Number(cell.dataset.c);
      this._setRoving(r * this._cols + c, false);
      this._onReveal(r, c);
    });

    this._root.addEventListener('touchcancel', () => this._cancelLongPress());
  }

  _cancelLongPress() {
    if (this._longPressTimer) clearTimeout(this._longPressTimer);
    this._longPressTimer = null;
  }

  /** Keyboard play: arrows move focus, Enter/Space reveal, F flags (layout-independent). */
  _bindKeyboard() {
    this._root.addEventListener('keydown', (e) => {
      const cell = e.target.closest('.cell');
      if (!cell) return;
      const r = Number(cell.dataset.r);
      const c = Number(cell.dataset.c);
      switch (e.key) {
        case 'ArrowUp': e.preventDefault(); this._moveFocus(-1, 0); break;
        case 'ArrowDown': e.preventDefault(); this._moveFocus(1, 0); break;
        case 'ArrowLeft': e.preventDefault(); this._moveFocus(0, -1); break;
        case 'ArrowRight': e.preventDefault(); this._moveFocus(0, 1); break;
        case 'Enter':
        case ' ': e.preventDefault(); this._onReveal(r, c); break;
        default:
          if (e.code === 'KeyF') { e.preventDefault(); this._onFlag(r, c); }
      }
    });
  }

  _moveFocus(dRow, dCol) {
    const cur = this._focusIndex;
    const r = Math.max(0, Math.min(this._rows - 1, Math.floor(cur / this._cols) + dRow));
    const c = Math.max(0, Math.min(this._cols - 1, (cur % this._cols) + dCol));
    this._setRoving(r * this._cols + c, true);
  }

  /** Move the single tab stop; optionally pull focus (keyboard navigation). */
  _setRoving(index, focus) {
    const prev = this._cells[this._focusIndex];
    const next = this._cells[index];
    if (!next) return;
    if (prev) prev.tabIndex = -1;
    next.tabIndex = 0;
    this._focusIndex = index;
    if (focus) next.focus();
  }

  /**
   * Apply a freshly-opened batch as a radial wave: stagger by Chebyshev
   * distance from the click origin (first opened cell), capped so big
   * openings still feel instant.
   */
  applyReveal(engine, openedIndices) {
    // Плотное поле: без per-cell --order и без волны — масс-открытие красится в один проход
    // (CSS .board--dense .cell--revealed гасит саму reveal-анимацию). Финальный DOM идентичен.
    if (this._root.classList.contains('board--dense')) {
      for (const i of openedIndices) this._paintRevealed(this._cells[i], engine.adjacent[i]);
      return;
    }
    const origin = openedIndices[0];
    const or = Math.floor(origin / this._cols);
    const oc = origin % this._cols;
    for (const i of openedIndices) {
      const ring = Math.max(
        Math.abs(Math.floor(i / this._cols) - or),
        Math.abs((i % this._cols) - oc),
      );
      const cell = this._cells[i];
      cell.style.setProperty('--order', String(Math.min(ring, MAX_STAGGER)));
      this._paintRevealed(cell, engine.adjacent[i]);
    }
  }

  _paintRevealed(cell, adjacent) {
    cell.classList.add('cell--revealed');
    cell.classList.remove('cell--flag');
    if (adjacent > 0) {
      cell.textContent = String(adjacent);
      cell.dataset.n = String(adjacent);
      cell.setAttribute('aria-label', `${adjacent} мин рядом`);
    } else {
      cell.setAttribute('aria-label', 'пусто');
    }
  }

  setFlag(i, flagged) {
    const cell = this._cells[i];
    cell.classList.toggle('cell--flag', flagged);
    cell.setAttribute('aria-label', flagged ? 'флаг' : 'закрытая клетка');
  }

  /** Reveal the whole minefield on a loss, staggering outward from the blast. */
  revealMines(engine) {
    this._root.classList.add('board--detonated');
    const { mines, wrongFlags } = engine.endgameCells();
    if (engine.detonatedIndex >= 0) {
      this._cells[engine.detonatedIndex].classList.add('cell--mine', 'cell--detonated');
    }
    const det = engine.detonatedIndex;
    const distance = (i) => {
      if (det < 0) return 0;
      const dr = Math.abs(Math.floor(i / this._cols) - Math.floor(det / this._cols));
      const dc = Math.abs((i % this._cols) - (det % this._cols));
      return Math.max(dr, dc);
    };
    for (const i of mines) {
      if (i === det) continue;
      const cell = this._cells[i];
      cell.style.setProperty('--order', String(Math.min(distance(i), MAX_STAGGER)));
      cell.classList.add('cell--mine');
    }
    for (const i of wrongFlags) {
      this._cells[i].classList.add('cell--wrong');
    }
  }

  /** Soft "all safe" confirmation flag-fill on a win. */
  flagRemaining(engine) {
    this._root.classList.add('board--cleared');
    for (const i of engine.endgameCells().mines) {
      this._cells[i].classList.add('cell--flag', 'cell--flag-auto');
    }
  }

  lock() {
    this._root.classList.add('board--locked');
  }

  unlock() {
    this._root.classList.remove('board--locked');
  }
}

/* ─────────────────────────── App ─────────────────────────── */

// Границы кастомного сектора. Мины ограничены size-10: движок требует
// mineCount < rows*cols - 9 (нужно ≥9 безопасных клеток под первый клик).
const CUSTOM_BOUNDS = Object.freeze({
  cols: { min: 5, max: 40 },
  rows: { min: 5, max: 24 },
  minMines: 1,
  safeReserve: 10,
});
const CUSTOM_KEY = 'funtime-minesweeper:custom';

function clampInt(value, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

class GameApp {
  constructor(refs) {
    this._refs = refs;
    this._best = new BestTimes();
    this._customCfg = this._loadCustom();
    this._difficulty = DIFFICULTIES.beginner;

    this._stopwatch = new Stopwatch((seconds) => this._renderTime(seconds));
    this._view = new BoardView(refs.board, {
      onReveal: (r, c) => this._handleReveal(r, c),
      onFlag: (r, c) => this._handleFlag(r, c),
    });

    this._buildDifficultyButtons();
    this._bindCustomControls();
    this._refs.resetButton.addEventListener('click', () => this.newGame(this._difficulty));
    this.newGame(this._difficulty);
  }

  /** Preset buttons from DIFFICULTIES + a custom "СВОЙ" sector — one source of truth. */
  _buildDifficultyButtons() {
    const frag = document.createDocumentFragment();
    const make = (cfg, onClick) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'diff';
      btn.dataset.difficulty = cfg.id;
      btn.setAttribute('aria-pressed', 'false');

      const name = document.createElement('span');
      name.className = 'diff__name';
      name.textContent = cfg.label;
      const sub = document.createElement('span');
      sub.className = 'diff__sub';
      sub.textContent = cfg.sub;
      btn.append(name, sub);

      btn.addEventListener('click', onClick);
      frag.appendChild(btn);
      return btn;
    };

    this._difficultyButtons = Object.values(DIFFICULTIES).map((cfg) => make(cfg, () => this.newGame(cfg)));
    this._customButton = make(this._customCfg, () => this.newGame(this._customCfg));
    this._difficultyButtons.push(this._customButton);

    this._refs.difficultyContainer.replaceChildren(frag);
  }

  /* ── Кастомный сектор ── */

  _buildCustomCfg(cols, rows, mines) {
    const c = clampInt(cols, CUSTOM_BOUNDS.cols.min, CUSTOM_BOUNDS.cols.max);
    const r = clampInt(rows, CUSTOM_BOUNDS.rows.min, CUSTOM_BOUNDS.rows.max);
    const maxMines = r * c - CUSTOM_BOUNDS.safeReserve;
    const m = clampInt(mines, CUSTOM_BOUNDS.minMines, maxMines);
    const density = Math.round((m / (r * c)) * 100);
    return { id: 'custom', label: 'СВОЙ', sub: `${c}×${r} · ${density}%`, rows: r, cols: c, mines: m };
  }

  _loadCustom() {
    let dims = { cols: 16, rows: 12, mines: 40 };
    try {
      const saved = JSON.parse(localStorage.getItem(CUSTOM_KEY) || 'null');
      if (saved && typeof saved.cols === 'number') dims = saved;
    } catch {
      /* corrupt entry — fall back to defaults */
    }
    return this._buildCustomCfg(dims.cols, dims.rows, dims.mines);
  }

  _saveCustom() {
    try {
      const { cols, rows, mines } = this._customCfg;
      localStorage.setItem(CUSTOM_KEY, JSON.stringify({ cols, rows, mines }));
    } catch {
      /* private mode / quota — settings just won't persist */
    }
  }

  _bindCustomControls() {
    const { customCols: cols, customRows: rows, customMines: mines } = this._refs;
    if (!cols || !rows || !mines) return;

    cols.value = String(this._customCfg.cols);
    rows.value = String(this._customCfg.rows);
    mines.value = String(this._customCfg.mines);

    const preview = () => {
      const cfg = this._buildCustomCfg(cols.value, rows.value, mines.value);
      mines.max = String(cfg.cols * cfg.rows - CUSTOM_BOUNDS.safeReserve);
      const density = Math.round((cfg.mines / (cfg.cols * cfg.rows)) * 100);
      this._refs.customDensity.textContent = `плотность ${density}%`;
      return cfg;
    };
    [cols, rows, mines].forEach((input) => input.addEventListener('input', preview));
    preview();

    this._refs.customApply.addEventListener('click', () => {
      const cfg = this._buildCustomCfg(cols.value, rows.value, mines.value);
      cols.value = String(cfg.cols); // отразить обрезанные до границ значения
      rows.value = String(cfg.rows);
      mines.value = String(cfg.mines);
      this._customCfg = cfg;
      this._saveCustom();
      this._customButton.querySelector('.diff__sub').textContent = cfg.sub;
      this.newGame(cfg);
    });
  }

  newGame(cfg) {
    this._difficulty = cfg;
    this._engine = new MinesweeperEngine(cfg.rows, cfg.cols, cfg.mines);

    this._stopwatch.reset();
    this._view.build(cfg.rows, cfg.cols);
    this._view.unlock();

    if (this._refs.customPanel) this._refs.customPanel.hidden = cfg.id !== 'custom';
    this._syncDifficultyButtons();
    this._renderMines();
    this._renderTime(0);
    this._renderBest();
    this._setFace(GameStatus.READY);
  }

  _handleReveal(r, c) {
    const before = this._engine.status;
    const result = this._engine.reveal(r, c);
    if (before === GameStatus.READY && result.status === GameStatus.PLAYING) {
      this._stopwatch.start();
      this._setFace(GameStatus.PLAYING);
    }
    if (result.revealed.length > 0) {
      this._view.applyReveal(this._engine, result.revealed);
    }
    if (result.status === GameStatus.LOST || result.status === GameStatus.WON) {
      this._endGame(result);
    }
  }

  _handleFlag(r, c) {
    const change = this._engine.toggleFlag(r, c);
    if (!change) return;
    this._view.setFlag(change.index, change.flagged);
    this._renderMines();
  }

  _endGame(result) {
    this._stopwatch.stop();
    this._renderTime(this._stopwatch.elapsed); // reconcile display with the value we record
    this._view.lock();
    if (result.status === GameStatus.LOST) {
      this._view.revealMines(this._engine);
      this._setFace(GameStatus.LOST);
    } else {
      this._view.flagRemaining(this._engine);
      this._refs.mineCounter.textContent = formatCounter(0); // sector cleared — all mines accounted for
      this._setFace(GameStatus.WON);
      // Рекорды — только для пресетов: у кастомных секторов размеры разные, общий рекорд бессмыслен
      if (this._difficulty.id !== 'custom') {
        const record = this._best.submit(this._difficulty.id, this._stopwatch.elapsed);
        this._renderBest(record);
      }
    }
  }

  _syncDifficultyButtons() {
    this._difficultyButtons.forEach((btn) => {
      const active = btn.dataset.difficulty === this._difficulty.id;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  _renderMines() {
    this._refs.mineCounter.textContent = formatCounter(this._engine.minesRemaining);
  }

  _renderTime(seconds) {
    const clamped = Math.min(seconds, 60 * 99 + 59);
    this._refs.timerMin.textContent = String(Math.floor(clamped / 60)).padStart(2, '0');
    this._refs.timerSec.textContent = String(clamped % 60).padStart(2, '0');
  }

  _renderBest(isRecord = false) {
    if (this._difficulty.id === 'custom') {
      this._refs.best.textContent = '—:—';
      this._refs.best.classList.remove('is-record');
      return;
    }
    const best = this._best.get(this._difficulty.id);
    this._refs.best.textContent = best === null ? '—:—' : formatTime(best);
    this._refs.best.classList.toggle('is-record', isRecord);
  }

  _setFace(status) {
    this._refs.statusWrap.dataset.status = status; // drives dot colour/pulse + label colour (no :has needed)
    this._refs.statusLabel.textContent = STATUS_TEXT[status];
  }
}

/* ─────────────────────────── Formatting ─────────────────────────── */

const STATUS_TEXT = Object.freeze({
  [GameStatus.READY]: '> ОЖИДАНИЕ ВВОДА',
  [GameStatus.PLAYING]: 'СЕКТОР АКТИВЕН',
  [GameStatus.WON]: 'СЕКТОР ЗАЧИЩЕН',
  [GameStatus.LOST]: 'ПОДРЫВ // ОПЕРАЦИЯ ПРОВАЛЕНА',
});

function formatTime(totalSeconds) {
  const clamped = Math.min(totalSeconds, 60 * 99 + 59);
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatCounter(n) {
  const sign = n < 0 ? '-' : '';
  return sign + String(Math.abs(n)).padStart(2, '0');
}

/* ─────────────────────────── Boot ─────────────────────────── */

document.addEventListener('DOMContentLoaded', () => {
  const $ = (sel) => document.querySelector(sel);
  new GameApp({
    board: $('#board'),
    mineCounter: $('#mine-counter'),
    timerMin: $('#timer-min'),
    timerSec: $('#timer-sec'),
    best: $('#best-time'),
    statusWrap: $('#status'),
    statusLabel: $('#status-label'),
    resetButton: $('#reset'),
    difficultyContainer: $('#difficulty'),
    customPanel: $('#custom-panel'),
    customCols: $('#custom-cols'),
    customRows: $('#custom-rows'),
    customMines: $('#custom-mines'),
    customDensity: $('#custom-density'),
    customApply: $('#custom-apply'),
  });
});
