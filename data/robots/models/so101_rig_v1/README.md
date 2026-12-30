# so101_rig_v1 — model bundle

A model bundle is what `dirgha robot replay --model-path <dir>` and
`dirgha robot model import` accept: a MuJoCo model plus the two records that say
on what terms it may be run.

| File | Required | Contents |
|---|---|---|
| `model.xml` | yes | The MuJoCo model (`.xml`, `.mjcf`, or a single file of either kind) |
| `LICENSE` | yes | The licence text. A bundle without it is refused with `model_licence_missing` |
| `provenance.json` | yes | Licence id, source, import date and the SHA-256 of every file. Missing it is refused with `model_provenance_missing` |

`provenance.json`:

```json
{
  "schema": "dirgha.robot_model/v1",
  "name": "so101_rig_v1",
  "licence": "Apache-2.0",
  "source": "where the model came from",
  "imported_at": "2026-12-23",
  "files": [{ "path": "model.xml", "sha256": "<64 hex>" }]
}
```

A file whose SHA-256 no longer matches its record is refused with
`model_provenance_invalid`, so editing a model in place cannot pass as the
model that was licensed.

## This bundle

`model.xml` is the `so101_6dof_arm` morphology written for this repository — a
six-joint arm chain with a gripper jaw, no CAD or vendor asset behind it. It is
the same model the sidecar carries inline, exported here so the licensed-bundle
path has a real bundle to exercise. It is synthetic: replaying an episode on it
says nothing about a physical SO-101.
