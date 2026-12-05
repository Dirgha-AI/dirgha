# circpack-mini

Pack circles (x, y, r) inside the unit square without overlap. A program in
`program_0/` prints one JSON line: {"circles": [[x, y, r], ...]}.
Higher packing score is better. `evaluate.py` is sealed: agents may read
`task.md` and program dirs, never modify the evaluator.
