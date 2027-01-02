#!/usr/bin/env python3
"""scripts/kiln/fake_trainer.py — no-GPU stand-in for the Kiln trainer seam.

Speaks the same `--job <dirgha.kiln-train-job.v1>` contract as
`src/tinker/kiln/train_sft.py` and writes an adapter stub plus `result.json`
with a deterministic loss curve, so the live provider path can be smoked end
to end on a CPU-only host. Its stamp is `kiln-trl-0.0.0-fake-trainer`, which
marks the artifact as synthetic; it proves the wiring, not model quality.
"""

import argparse
import hashlib
import json
import math
import time
from datetime import datetime, timezone
from pathlib import Path


def iso_utc(ts: float) -> str:
    return (
        datetime.fromtimestamp(ts, tz=timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Kiln fake trainer (no GPU)")
    parser.add_argument("--job", required=True)
    args = parser.parse_args()

    job = json.loads(Path(args.job).read_text(encoding="utf-8"))
    if job.get("schemaVersion") != "dirgha.kiln-train-job.v1":
        raise SystemExit("job_schema_unsupported")
    recipe = job["recipe"]
    params = recipe.get("methodParams") or {}
    output_dir = Path(job["outputDir"])
    adapter_dir = output_dir / "adapter"
    adapter_dir.mkdir(parents=True, exist_ok=True)

    digests = json.dumps(
        {"recipeDigest": job["recipeDigest"], "dataset": recipe["datasetDigest"]},
        sort_keys=True,
    ).encode("utf-8")
    seed = int(hashlib.sha256(digests).hexdigest()[:8], 16) / 0xFFFFFFFF
    epochs = int(params.get("epochs", 1))
    steps = max(4, epochs * 4)

    started = time.time()
    time.sleep(0.05)
    training_log = []
    for step in range(1, steps + 1):
        loss = max(0.01, 2.2 * math.exp(-step / (steps / 2.2)) + 0.05 * ((seed + step) % 7) / 7)
        training_log.append({"step": step, "loss": round(loss, 6)})
    ended = time.time()

    adapter_file = adapter_dir / "adapter_config.json"
    adapter_file.write_text(
        json.dumps(
            {
                "peft_type": "LORA",
                "synthetic": True,
                "base_model": recipe["baseModel"],
                "recipe_digest": job["recipeDigest"],
                "lora_rank": params.get("loraRank"),
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    eval_loss = round(training_log[-1]["loss"] * 1.08, 6)
    accuracy = round(0.5 + seed * 0.25, 6)
    packing = bool(params.get("packing", False))
    trainer_args = {
        "gradient_checkpointing": bool(params.get("gradientCheckpointing", False)),
        "padding_free": bool(params.get("paddingFree", True)) and not packing,
        "packing": packing,
    }
    result = {
        "trlVersion": "0.0.0-fake-trainer",
        "peftVersion": "fake",
        "torchVersion": "fake",
        "trainingLog": training_log,
        "evalResults": [
            {"metric": "eval_loss", "value": eval_loss},
            {"metric": "accuracy", "value": accuracy},
            {"metric": "perplexity", "value": round(math.exp(min(eval_loss, 20.0)), 6)},
        ],
        "trainerArgs": trainer_args,
        "gpuSeconds": max(0.001, ended - started),
        "startedAt": iso_utc(started),
        "endedAt": iso_utc(ended),
    }
    tmp = output_dir / "result.json.tmp"
    tmp.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    tmp.replace(output_dir / "result.json")
    print(json.dumps({"ok": True, "synthetic": True, "steps": steps}))


if __name__ == "__main__":
    main()
