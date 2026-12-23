# medical-imaging-mini

Segment the bright sphere in `phantom.npy`, a synthetic phantom saved as a
float array of shape `(32, 32, 3)` (a 32x32 field with three intensity
channels). A program in `program_0/` prints one JSON line:
`{"mask": [[...]]}` — nested lists of 0/1 ints with shape 32 rows x
32 columns, where `1` marks foreground (the bright sphere) and `0` marks
background.

Higher Dice score is better. The sealed evaluator computes the Dice
coefficient of the predicted mask against `ground_truth_mask.npy` (bool,
shape `(32, 32)`): `2 * |pred ∩ truth| / (|pred| + |truth|)`, so the score
is in `[0, 1]` and an all-zero mask scores 0. Simple threshold segmentation
of the phantom is allowed and is the baseline — no deep-learning
dependencies (no torch/MONAI) are needed, only numpy. `evaluate.py` is
sealed: agents may read `task.md` and program dirs, never modify the
evaluator.
