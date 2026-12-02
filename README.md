# Nonogram solver (SAT version)

Line propagation first, then the puzzle is encoded as SAT and solved with
an embedded deterministic Kissat 4.0.4 core (WebAssembly, gzip+base64 in
`main.ts`; MIT licence notice for Kissat is in the source file).

Practice set (Node 22.23.4, two runs): **1,000,000 points, 10/10 solved**,
outputs byte-identical across runs, ~37.8 s total locally.
