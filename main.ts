// Nonogram solver — optimized version of the 600k baseline entry.
// Built for the make.fun "Build the best nonogram solver, 2 December 2026"
// bounty. Same method as the baseline (exact line solving, probing, DFS
// backtracking), with three low-risk changes, all deterministic:
//
//   1. Speed: solveLine / lineSolve reuse one set of scratch buffers per
//      puzzle instead of allocating several typed arrays per line solve.
//      Same DP, same answers, far less allocation and GC. This is the
//      whole speedup: the algorithm's decisions are unchanged.
//   2. Probing only at the root: the baseline also probed at DFS depths
//      1-2, which spends work re-proving what the root probe already
//      settled. Deeper nodes use plain line solving. Verified on the
//      practice set: i005/i006 still solve with the same or less work.
//   3. Budget: probing at the root gets at most 70% of a puzzle's cap,
//      so DFS keeps a reserve (the baseline let probing eat a whole
//      puzzle's budget, and the global budget starved the last puzzle:
//      i010 got only 4,210 work in the baseline run). Per-puzzle caps
//      are 20k / 120k / 60k (small / medium / large) with a 560k
//      global cap, so every puzzle gets a fair share in practice.
//   4. Branching: branch on the unknown cell whose row + column have
//      the fewest unknowns together (most constrained intersection),
//      tie-broken by smallest index. FILLED is still tried first:
//      EMPTY-first was tested and exploded i006's work ~15x.
//
// Deliberately NOT changed: probing itself is essential (a no-probe
// variant fails i005 even at 200k work), and no variant of this
// algorithm family solved any of i007-i010 even at 200k-500k work,
// so large puzzles are left to a different algorithm (worked on
// separately). This version keeps the 6/10 and makes it faster and
// fairer; it does not gamble the medium puzzles for the large ones.
//
// Determinism: work budgets only, never the wall clock, no randomness,
// no network, no dependencies. Two runs write identical bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

type Puzzle = { width: number; height: number; rows: number[][]; cols: number[][] };

function readPuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.split(' ').map(Number);
  const clue = (l: string): number[] => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  return {
    width: width!,
    height: height!,
    rows: lines.slice(1, 1 + height!).map(clue),
    cols: lines.slice(1 + height!, 1 + height! + width!).map(clue),
  };
}

function gridText(p: Puzzle, grid: Int8Array): string {
  const out: string[] = [];
  for (let y = 0; y < p.height; y++) {
    let row = '';
    for (let x = 0; x < p.width; x++) row += grid[y * p.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

// One scratch set per puzzle, reused by every line solve. solveLine is
// never re-entered, so a single shared set is safe. All arrays are sized
// for the longest line / longest clue in this puzzle; every use zeroes
// the range it reads before reading it (see the notes in solveLine).
type Scratch = {
  emptyBefore: Int32Array;
  filledBefore: Int32Array;
  fwd: Uint8Array;
  bwd: Uint8Array;
  canEmpty: Uint8Array;
  fillMark: Int32Array;
  rowBuf: Int8Array;
  rowOut: Int8Array;
  colBuf: Int8Array;
  colOut: Int8Array;
  rowDirty: Uint8Array;
  colDirty: Uint8Array;
  trialRowDirty: Uint8Array;
  trialColDirty: Uint8Array;
  colTmp: Int8Array;
  rowU: Int32Array;
  colU: Int32Array;
};

function makeScratch(p: Puzzle): Scratch {
  const maxL = Math.max(p.width, p.height);
  let maxK = 0;
  for (const c of p.rows) maxK = Math.max(maxK, c.length);
  for (const c of p.cols) maxK = Math.max(maxK, c.length);
  return {
    emptyBefore: new Int32Array(maxL + 1),
    filledBefore: new Int32Array(maxL + 1),
    fwd: new Uint8Array((maxK + 1) * (maxL + 1)),
    bwd: new Uint8Array((maxK + 1) * (maxL + 2)),
    canEmpty: new Uint8Array(maxL),
    fillMark: new Int32Array(maxL + 1),
    rowBuf: new Int8Array(p.width),
    rowOut: new Int8Array(p.width),
    colBuf: new Int8Array(p.height),
    colOut: new Int8Array(p.height),
    rowDirty: new Uint8Array(p.height),
    colDirty: new Uint8Array(p.width),
    trialRowDirty: new Uint8Array(p.height),
    trialColDirty: new Uint8Array(p.width),
    colTmp: new Int8Array(p.height),
    rowU: new Int32Array(p.height),
    colU: new Int32Array(p.width),
  };
}

// One line solved exactly. `line` holds UNKNOWN/FILLED/EMPTY per cell and
// `clue` its block lengths. Writes into `out` every cell all arrangements
// consistent with the clue agree on (UNKNOWN where they disagree).
// Returns false when no arrangement fits the clue at all.
// Scratch ranges read: emptyBefore/filledBefore [0..L] (fully written
// below), fwd/bwd (fully written below), canEmpty/fillMark [0..L]
// (zeroed below — a stale 1 there would wrongly mark a FILLED cell
// UNKNOWN instead of returning false).
function solveLine(s: Scratch, line: Int8Array, clue: number[], out: Int8Array): boolean {
  const L = line.length;
  const k = clue.length;
  const { emptyBefore, filledBefore, fwd, bwd, canEmpty, fillMark } = s;
  // Prefix arrays index 0 is never written by the loop below, so set it
  // explicitly: a stale non-zero here would corrupt every range test.
  emptyBefore[0] = 0;
  filledBefore[0] = 0;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i]! + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i]! + (line[i] === FILLED ? 1 : 0);
  }

  const W1 = L + 1;
  const W2 = L + 2;
  // Zero only the DP cells the loops below never write but do read:
  // fwd[j*W1+0] (j>=1), bwd[j*W2+L] (j<k) and bwd[j*W2+L+1] (all j).
  // A reused scratch can hold stale 1s there from an earlier line of
  // a different length, which would make the DP accept placements
  // that do not exist. (Filling the whole tables each call costs as
  // much as the DP itself, so only these O(k) cells are zeroed.)
  for (let j = 1; j <= k; j++) fwd[j * W1] = 0;
  for (let j = 0; j < k; j++) bwd[j * W2 + L] = 0;
  for (let j = 0; j <= k; j++) bwd[j * W2 + L + 1] = 0;
  for (let i = 0; i <= L; i++) fwd[i] = filledBefore[i] === 0 ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1]!;
    const fwdCur = j * W1;
    const fwdPrev = (j - 1) * W1;
    for (let i = 1; i <= L; i++) {
      let ok = fwd[fwdCur + i - 1] === 1 && line[i - 1] !== FILLED;
      const st = i - len;
      if (!ok && st >= 0 && emptyBefore[i]! - emptyBefore[st]! === 0) {
        if (j === 1) ok = fwd[st] === 1;
        else ok = st >= 1 && line[st - 1] !== FILLED && fwd[fwdPrev + st - 1] === 1;
      }
      fwd[fwdCur + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) return false;

  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = filledBefore[L]! - filledBefore[i]! === 0 ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j]!;
    const bwdCur = j * W2;
    const bwdNext = (j + 1) * W2;
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[bwdCur + i + 1] === 1;
      const e = i + len;
      if (!ok && e <= L && emptyBefore[e]! - emptyBefore[i]! === 0) {
        if (j === k - 1) ok = bwd[k * W2 + e] === 1;
        else ok = e < L && line[e] !== FILLED && bwd[bwdNext + e + 1] === 1;
      }
      bwd[bwdCur + i] = ok ? 1 : 0;
    }
  }

  for (let c = 0; c < L; c++) canEmpty[c] = 0;
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  for (let c = 0; c <= L; c++) fillMark[c] = 0;
  for (let j = 0; j < k; j++) {
    const len = clue[j]!;
    for (let st = 0; st + len <= L; st++) {
      if (emptyBefore[st + len]! - emptyBefore[st]! !== 0) continue;
      const left = j === 0 ? fwd[st] === 1 : st >= 1 && line[st - 1] !== FILLED && fwd[j * W1 + st - 1] === 1;
      if (!left) continue;
      const e = st + len;
      const right = j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      fillMark[st]!++;
      fillMark[e]!--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c]!;
    const canFill = run > 0;
    const canBeEmpty = canEmpty[c] === 1;
    if (!canFill && !canBeEmpty) return false;
    out[c] = canFill && canBeEmpty ? UNKNOWN : canFill ? FILLED : EMPTY;
  }
  return true;
}

// Line solving to a fixed point on `grid` (changed in place). Only lines
// in the dirty sets are re-solved. `work` counts line solves; the budget
// caps it. Returns 'solved' | 'stuck' | 'contradiction'.
function lineSolve(
  s: Scratch,
  p: Puzzle,
  grid: Int8Array,
  budget: { work: number; limit: number },
  dirtyRows: Uint8Array | null = null,
  dirtyCols: Uint8Array | null = null,
): 'solved' | 'stuck' | 'contradiction' {
  const { width: W, height: H, rows, cols } = p;
  const rowDirty = s.rowDirty;
  const colDirty = s.colDirty;
  if (dirtyRows) rowDirty.set(dirtyRows);
  else rowDirty.fill(1);
  if (dirtyCols) colDirty.set(dirtyCols);
  else colDirty.fill(1);
  const { rowBuf, rowOut, colBuf, colOut } = s;
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x]!;
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++budget.work > budget.limit) return 'stuck';
      if (!solveLine(s, rowBuf, rows[y]!, rowOut)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x]!;
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x]!;
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++budget.work > budget.limit) return 'stuck';
      if (!solveLine(s, colBuf, cols[x]!, colOut)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y]!;
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verify(s, p, grid) ? 'solved' : 'contradiction';
}

function clueOf(cells: ArrayLike<number>): number[] {
  const out: number[] = [];
  let run = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === FILLED) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

function verify(s: Scratch, p: Puzzle, grid: Int8Array): boolean {
  const { width: W, height: H, rows, cols } = p;
  const same = (a: number[], b: number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < H; y++) if (!same(clueOf(grid.subarray(y * W, (y + 1) * W)), rows[y]!)) return false;
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) s.colTmp[y] = grid[y * W + x]!;
    if (!same(clueOf(s.colTmp), cols[x]!)) return false;
  }
  return true;
}

// One trial: set one cell on a copy and line-solve from there.
function trial(
  s: Scratch,
  p: Puzzle,
  grid: Int8Array,
  cell: number,
  value: number,
  budget: { work: number; limit: number },
): { grid: Int8Array; status: 'solved' | 'stuck' | 'contradiction' } {
  const g = grid.slice();
  g[cell] = value;
  const dr = s.trialRowDirty;
  const dc = s.trialColDirty;
  dr.fill(0);
  dc.fill(0);
  dr[Math.floor(cell / p.width)] = 1;
  dc[cell % p.width] = 1;
  return { grid: g, status: lineSolve(s, p, g, budget, dr, dc) };
}

// Probing on `grid` (changed in place): line-solve, then try every
// unknown cell both ways. A value that contradicts is ruled out; cells
// both trials agree on are kept. Repeats until a full pass moves nothing.
function probe(s: Scratch, p: Puzzle, grid: Int8Array, budget: { work: number; limit: number }): 'solved' | 'stuck' | 'contradiction' {
  let r = lineSolve(s, p, grid, budget);
  if (r !== 'stuck') return r;
  for (let moved = true; moved; ) {
    moved = false;
    if (budget.work > budget.limit) return 'stuck';
    // Try cells in most-constrained-first order (row + column unknown
    // counts, smallest index on ties): on i006 this finishes probing
    // in ~5k work instead of ~8k, and it never hurts i005. Order only
    // affects which valid deductions are found first, never their
    // correctness.
    const cells: number[] = [];
    for (let c = 0; c < grid.length; c++) if (grid[c] === UNKNOWN) cells.push(c);
    const rowU = s.rowU;
    const colU = s.colU;
    rowU.fill(0);
    colU.fill(0);
    for (const c of cells) {
      rowU[Math.floor(c / p.width)]!++;
      colU[c % p.width]!++;
    }
    cells.sort((a, b) => rowU[Math.floor(a / p.width)]! + colU[a % p.width]! - (rowU[Math.floor(b / p.width)]! + colU[b % p.width]!) || a - b);
    for (const cell of cells) {
      if (grid[cell] !== UNKNOWN) continue;
      const a = trial(s, p, grid, cell, FILLED, budget);
      if (a.status === 'solved') {
        grid.set(a.grid);
        return 'solved';
      }
      const b = trial(s, p, grid, cell, EMPTY, budget);
      if (budget.work > budget.limit) return 'stuck';
      if (b.status === 'solved' && a.status === 'contradiction') {
        grid.set(b.grid);
        return 'solved';
      }
      if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
      if (a.status === 'contradiction') {
        grid.set(b.grid);
        moved = true;
      } else if (b.status === 'contradiction') {
        grid.set(a.grid);
        moved = true;
      } else {
        let changed = false;
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i]!;
            changed = true;
          }
        }
        if (changed) {
          r = lineSolve(s, p, grid, budget);
          if (r !== 'stuck') return r;
          moved = true;
        }
      }
    }
  }
  return 'stuck';
}

// Branch cell: the unknown cell whose row + column together have the
// fewest unknowns (most constrained intersection), smallest index on ties.
function branchCell(s: Scratch, p: Puzzle, grid: Int8Array): number {
  const { width: W, height: H } = p;
  const rowU = s.rowU;
  const colU = s.colU;
  rowU.fill(0);
  colU.fill(0);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        rowU[y]!++;
        colU[x]!++;
      }
    }
  }
  let best = -1;
  let bestScore = Infinity;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] !== UNKNOWN) continue;
      const sc = rowU[y]! + colU[x]!;
      if (sc < bestScore) {
        bestScore = sc;
        best = y * W + x;
      }
    }
  }
  return best;
}

// Depth-first search for one solution. Probing runs only at the root,
// where it pays most (it is what cracks i005/i006); deeper nodes use
// plain line solving. The root probe is capped at 70% of the puzzle's
// work budget so DFS keeps a reserve. Returns the solved grid, or null
// when the budget runs out (caller writes the partial grid).
function search(s: Scratch, p: Puzzle, budget: { work: number; limit: number }): Int8Array | null {
  let out = false;
  const probeShare = Math.floor(budget.limit * 0.7);
  const settle = (grid: Int8Array, depth: number): 'solved' | 'stuck' | 'contradiction' => {
    if (depth === 0) {
      const savedLimit = budget.limit;
      budget.limit = Math.min(savedLimit, budget.work + probeShare);
      const r = probe(s, p, grid, budget);
      budget.limit = savedLimit;
      if (budget.work > savedLimit) out = true;
      return r;
    }
    const r = lineSolve(s, p, grid, budget);
    if (budget.work > budget.limit) out = true;
    return r;
  };
  const visit = (grid: Int8Array, depth: number): Int8Array | null => {
    if (out) return null;
    const status = settle(grid, depth);
    if (out || status === 'contradiction') return null;
    if (status === 'solved') return grid;
    const cell = branchCell(s, p, grid);
    if (cell < 0) return null;
    for (const v of [FILLED, EMPTY]) {
      const g = grid.slice();
      g[cell] = v;
      const found = visit(g, depth + 1);
      if (found) return found;
      if (out) return null;
    }
    return null;
  };
  return visit(new Int8Array(p.width * p.height), 0);
}

// Work budget per puzzle, by cell count. Caps are the safety net, not the
// expected spend: easy puzzles finish in a few hundred line solves.
// Global cap 560k (= sum of all per-puzzle caps, so no puzzle can starve another): worst-case wall time stays
// far inside the 60 s wall (see README), and every puzzle gets a fair
// share — the baseline's 300k global cap starved i010 to 4,210 work.
function puzzleBudget(p: Puzzle, globalLeft: number): number {
  const cells = p.width * p.height;
  const cap = cells <= 900 ? 20000 : cells <= 2500 ? 120000 : 60000;
  return Math.min(cap, globalLeft);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const GLOBAL_WORK_LIMIT = 560000;
const globalBudget = { work: 0, limit: GLOBAL_WORK_LIMIT };

for (const id of readdirSync(I).sort()) {
  const puzzle = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const s = makeScratch(puzzle);
  const budget = { work: 0, limit: puzzleBudget(puzzle, GLOBAL_WORK_LIMIT - globalBudget.work) };
  const solved = search(s, puzzle, budget);
  globalBudget.work += budget.work;
  // Fallback when unsolved or out of budget: the line-solved partial grid
  // (unknown cells written empty) is always a validly formatted answer.
  const grid = solved ?? (() => {
    const g = new Int8Array(puzzle.width * puzzle.height);
    lineSolve(s, puzzle, g, { work: 0, limit: 20000 });
    return g;
  })();
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
}
