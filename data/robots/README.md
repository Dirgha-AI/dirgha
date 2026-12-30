# Robot tasks and models

Two checked-in registries sit here.

`tasks/*.json` — named replays. `dirgha robot replay --task ribbon_cable_recovery`
reads one of these instead of a pile of flags: the dataset, the episode, the
model and the BLAKE3 trace the recording must reproduce. The schema is
`dirgha.robot_task/v1`; see [robotics.md](../../../docs/robotics.md#named-tasks).

`models/<name>/` — model bundles that may be handed to `--model-path`. Each one
carries its MuJoCo XML, a `LICENSE` and a `provenance.json` recording the licence
id, the source and the SHA-256 of every file. A bundle missing either record is
refused with a named reason (`model_licence_missing`, `model_provenance_missing`)
instead of being replayed on unclear terms. `dirgha robot model import` writes
one and `dirgha robot model list` shows what is installed.
