# lab-simulation-mini

Simulated liquid-handler dispatch. A program in `program_0/` prints one
JSON line: `{"targets": [[x, y], ...]}` — well coordinates (mm) the
simulated pipette should dispense into, in order. Wells are defined in
`wells.json` (task root).

The sealed evaluator rolls a deterministic 2D pipette simulation: the arm
starts at (0, 0), moves in straight lines at a fixed speed, and each
dispense lands with a deterministic offset that grows with travel speed
and distance (hash-seeded jitter — same inputs, same physics, every run).
A target counts as hit when the landing point is within tolerance of a
well centre AND the total step budget (wall-clock steps in simulator
units) is not exceeded. Score = hits / targets dispatched.

Higher is better. `evaluate.py` is sealed: agents may read `task.md` and
program dirs, never modify the evaluator. This pack is the no-install
stand-in for a MuJoCo workcell twin (see `skills/mujoco/SKILL.md`); the
contract — program proposes actions, sealed sim scores them — is identical
when the physics backend becomes MuJoCo.
