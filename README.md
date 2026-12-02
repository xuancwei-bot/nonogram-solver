# Nonogram solver — optimized baseline (600k)

Optimized version of the baseline entry in `../entry/` (which is left
untouched as the control). Same method — exact line solving, probing,
depth-first backtracking — with low-risk changes only. Node 22,
no dependencies, no network, deterministic (work budgets, never the
wall clock, no randomness).

## What changed vs the baseline

1. **Scratch reuse (speed).** `solveLine` / `lineSolve` reuse one set of
   scratch buffers per puzzle instead of allocating several typed
   arrays per line solve. Same DP, same answers. The DP's range
   closures were inlined and row offsets hoisted. (One trap found
   while doing this: several DP cells are read but never written by
   the loops — `fwd[j][0]`, `bwd[j][L]`, `bwd[j][L+1]` — and must be
   zeroed, or a reused scratch holds stale 1s from an earlier line
   of a different length. The first version missed this and solved
   i003/i005/i006 worse; the fix is the O(k) zeroing in `solveLine`.)
2. **Probe only at the root.** The baseline also probed at DFS depths
   1–2, re-proving what the root probe already settled. Deeper nodes
   use plain line solving.
3. **Probe cells in most-constrained-first order** (row + column
   unknown counts, smallest index on ties). On i006 this finishes
   probing in ~5.0k work instead of ~8.2k; on i005 it cuts total
   work from ~75.5k to ~55.6k. Order only affects which valid
   deductions are found first, never their correctness.
4. **Branching: most-constrained cell** (row + column unknowns
   together, smallest index on ties), FILLED tried first.
   EMPTY-first was tested and exploded i006's work ~15x.
5. **Budget: probing gets at most 70% of a puzzle's cap**, so DFS
   keeps a reserve. Caps are 20k / 120k / 60k (small / medium /
   large), global 560k — exactly the sum of the per-puzzle caps for
   the fixed size distribution (4 small, 2 medium, 4 large), so no
   puzzle can starve another. The baseline's 300k global cap starved
   i010 to 4,210 work; here i010 gets its full 60k.

## What was deliberately NOT changed

- **Probing itself is essential.** A no-probe variant fails i005
  even at 200k work (probing is what cracks it: 1,874 → 26
  unknowns). It is kept, at the root, with a 70% share.
- **No variant of this algorithm family solved any large puzzle:**
  ordinary DFS, probing DFS, most-constrained branching, and
  EMPTY-first were all tried on i007 at 200k–500k work and failed,
  and raising i007's budget 10x also failed. Large puzzles need a
  fundamentally different algorithm (worked on separately), so this
  version does not gamble the medium puzzles for them: it keeps
  6/10 and makes it faster and fairer.

## Measured results (practice set, Node 22.23.4)

| puzzle | size | baseline | optimized |
|---|---|---|---|
| i001 | 22×17 | solved, 128 work, 9 ms | solved, 128 work, 18 ms |
| i002 | 23×20 | solved, 642 work, 87 ms | solved, 648 work, 59 ms |
| i003 | 30×24 | solved, 265 work, 6 ms | solved, 265 work, 9 ms |
| i004 | 26×21 | solved, 237 work, 3 ms | solved, 238 work, 2 ms |
| i005 | 44×43 | solved, 75,852 work, 1,716 ms | solved, 55,643 work, 1,019 ms |
| i006 | 49×40 | solved, 8,661 work, 202 ms | solved, 5,078 work, 86 ms |
| i007 | 61×66 | unsolved, 70,002 work | unsolved, 60,001 work |
| i008 | 60×67 | unsolved, 70,002 work | unsolved, 60,001 work |
| i009 | 65×69 | unsolved, 70,001 work | unsolved, 60,001 work |
| i010 | 65×68 | unsolved, 4,211 work (starved) | unsolved, 60,001 work |

- **Score (kit checker): 600,000 — 6/10**, same as the baseline
  (baseline 200,000). Every solution file ≤ 8,192 bytes.
- **Total time: 8.0–8.2 s** (two runs: 8.04 s, 8.16 s), vs the
  baseline's 10.8–11.2 s. Total work 302k (baseline 300k, but
  distributed fairly instead of starving i010).
- **Determinism: two runs write byte-identical outputs**
  (verified with `diff -r`).
- **Directory size: 24,510 bytes** (main.ts + LICENSE + README),
  far below the 1 MiB limit.

## Run

```sh
MAKEFUN_INPUT_DIR=<kit>/practice/input \
MAKEFUN_OUTPUT_DIR=<out> \
node main.ts
```

## Open uncertainties

- Sandbox wall time is estimated, not measured: 8 s locally on this
  VM (1.5 shared CPUs, Node single-threaded) should be ~8–16 s on
  the 1-CPU sandbox, inside the 60 s wall, but the sandbox machine
  itself was not available to test on.
- A final-set large puzzle solvable by this algorithm in the
  60k–120k work window would be missed by the 60k large cap;
  practice evidence says large puzzles do not solve even at 500k,
  so this is judged unlikely, but it is a real trade-off, not a
  proof.
- Worst case (every puzzle burns its full cap) is 560k work,
  ~15 s locally; still inside 60 s, but with less margin than the
  typical 8 s run.
