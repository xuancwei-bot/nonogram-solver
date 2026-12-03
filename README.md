# Nonogram solver — BP-guided golf version

Pure TypeScript, no WASM, no dependencies. Belief-propagation-guided search
with line solving. 3,447 bytes.

Verified locally (Node 22.23.4, two runs):
- Practice set: 10/10 solved, 1,000,000 points
- Total time: 10.9 s / 10.7 s
- Outputs byte-identical across runs (deterministic)
