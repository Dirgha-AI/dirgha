#!/usr/bin/env python3
"""kiln/train_sft.py — single-box TRL SFTTrainer driver for Dirgha Kiln.

Reads a ``dirgha.kiln-train-job.v1`` manifest (``--job <path>``) written by
``src/tinker/kiln-provider.ts``, fine-tunes the recipe's base model with
TRL's ``SFTTrainer`` (LoRA, QLoRA or full SFT), and writes the adapter/model
plus ``result.json`` into the job's ``outputDir``. The Node provider wraps
those files in an artifact digest and the signed receipt.

Exit codes: 0 ok · 2 manifest invalid · 3 trainer dependency missing ·
4 dataset/training failed.
"""

import argparse
import inspect
import json
import math
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

JOB_SCHEMA = "dirgha.kiln-train-job.v1"


def fail(code: int, reason: str) -> None:
    sys.stderr.write(json.dumps({"error": reason}) + "\n")
    sys.stderr.flush()
    raise SystemExit(code)


def iso_utc(ts: float) -> str:
    return (
        datetime.fromtimestamp(ts, tz=timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def load_job(path: str) -> dict:
    try:
        job = json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001 - surfaced as a named reason
        fail(2, f"job_read_failed:{exc}")
    if not isinstance(job, dict):
        fail(2, "job_not_object")
    if job.get("schemaVersion") != JOB_SCHEMA:
        fail(2, "job_schema_unsupported")
    for field in ("recipe", "datasetPath", "outputDir", "recipeDigest", "jobId"):
        if not job.get(field):
            fail(2, f"job_field_missing:{field}")
    return job


def main() -> None:
    parser = argparse.ArgumentParser(description="Dirgha Kiln TRL SFTTrainer driver")
    parser.add_argument("--job", required=True)
    args = parser.parse_args()
    job = load_job(args.job)

    recipe = job["recipe"]
    method = recipe.get("method")
    params = recipe.get("methodParams") or {}
    if method not in ("lora", "qlora", "sft"):
        fail(2, f"method_unsupported:{method}")

    try:
        import torch
        import transformers
        import trl
        import peft
        from datasets import load_dataset
        from trl import SFTConfig, SFTTrainer
    except Exception as exc:  # noqa: BLE001
        fail(3, f"trainer_dependency_missing:{type(exc).__name__}:{exc}")

    output_dir = Path(job["outputDir"])
    output_dir.mkdir(parents=True, exist_ok=True)
    save_dir = output_dir / ("model" if method == "sft" else "adapter")
    save_dir.mkdir(parents=True, exist_ok=True)
    adapter_dir = save_dir

    seed = int(recipe["seed"])
    transformers.set_seed(seed)
    torch.manual_seed(seed)

    cuda = torch.cuda.is_available()
    bf16 = cuda and bool(getattr(torch.cuda, "is_bf16_supported", lambda: False)())
    dtype = torch.bfloat16 if bf16 else (torch.float16 if cuda else torch.float32)

    base_model = str(recipe["baseModel"])
    tokenizer = transformers.AutoTokenizer.from_pretrained(base_model)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token
    tokenizer.padding_side = "right"

    model_kwargs = {"torch_dtype": dtype}
    if method == "qlora":
        bits = int(params.get("quantizationBits", 4))
        try:
            from transformers import BitsAndBytesConfig
        except Exception as exc:  # noqa: BLE001
            fail(3, f"qlora_dependency_missing:{type(exc).__name__}:{exc}")
        if bits == 4:
            model_kwargs["quantization_config"] = BitsAndBytesConfig(
                load_in_4bit=True,
                bnb_4bit_quant_type="nf4",
                bnb_4bit_compute_dtype=dtype,
                bnb_4bit_use_double_quant=bool(params.get("doubleQuant", True)),
            )
        else:
            model_kwargs["quantization_config"] = BitsAndBytesConfig(load_in_8bit=True)
        model_kwargs["device_map"] = "auto"
    elif cuda:
        model_kwargs["device_map"] = "auto"

    model = transformers.AutoModelForCausalLM.from_pretrained(base_model, **model_kwargs)

    dataset_path = Path(job["datasetPath"])
    if not dataset_path.is_file():
        fail(4, "dataset_missing")
    try:
        dataset = load_dataset("json", data_files=str(dataset_path), split="train")
    except Exception as exc:  # noqa: BLE001
        fail(4, f"dataset_load_failed:{type(exc).__name__}:{exc}")

    columns = set(dataset.column_names)
    if "text" in columns:
        pass
    elif "messages" in columns:
        dataset = dataset.map(
            lambda row: {
                "text": tokenizer.apply_chat_template(
                    row["messages"], tokenize=False, add_generation_prompt=False
                )
            }
        )
    elif "prompt" in columns and "completion" in columns:
        dataset = dataset.map(
            lambda row: {"text": f"{row['prompt']}{row['completion']}"}
        )
    else:
        fail(4, "dataset_field_unsupported:expected_text_or_messages_or_prompt_completion")
    extras = [c for c in dataset.column_names if c != "text"]
    if extras:
        dataset = dataset.remove_columns(extras)

    if len(dataset) >= 10:
        split = dataset.train_test_split(test_size=0.1, seed=seed)
        train_ds, eval_ds = split["train"], split["test"]
    else:
        train_ds, eval_ds = dataset, dataset

    epochs = float(params.get("epochs", 1))
    batch = int(params.get("batchSize", 1))
    learning_rate = float(params.get("learningRate", 1e-4))
    max_seq_len = int(params.get("maxSeqLen", 1024))

    # Trainer knobs are resolved here so TRL's SFTConfig defaults never win
    # silently. Measured on one A10G, Qwen2.5-1.5B LoRA r=16, batch 4,
    # maxSeqLen 512, 500 steps (plans/2027-01-02-unsloth-parity.md):
    #   gradient_checkpointing off -> 0.222 s/step, 8.26 GB VRAM
    #   gradient_checkpointing on  -> 0.310 s/step, 3.45 GB VRAM (TRL default)
    #   padding_free on            -> 0.208 s/step, 6.28 GB VRAM
    #   packing on                 -> 1.45x wall per example vs new default (opt-in)
    gradient_checkpointing = bool(params.get("gradientCheckpointing", False))
    packing = bool(params.get("packing", False))
    padding_free = bool(params.get("paddingFree", True)) and not packing

    config_fields = set(getattr(SFTConfig, "__dataclass_fields__", {}).keys())
    config_kwargs = {
        "output_dir": str(adapter_dir),
        "num_train_epochs": epochs,
        "learning_rate": learning_rate,
        "per_device_train_batch_size": batch,
        "per_device_eval_batch_size": max(1, batch),
        "logging_steps": 1,
        "save_strategy": "no",
        "report_to": "none",
        "seed": seed,
        "data_seed": seed,
    }
    if config_fields:
        for key in ("max_length", "max_seq_length"):
            if key in config_fields:
                config_kwargs[key] = max_seq_len
                break
        for key in ("eval_strategy", "evaluation_strategy"):
            if key in config_fields:
                config_kwargs[key] = "epoch"
                break
        if "dataset_text_field" in config_fields:
            config_kwargs["dataset_text_field"] = "text"
        if "gradient_checkpointing" in config_fields:
            config_kwargs["gradient_checkpointing"] = gradient_checkpointing
        if "padding_free" in config_fields:
            config_kwargs["padding_free"] = padding_free
        if "packing" in config_fields:
            config_kwargs["packing"] = packing
        if not cuda and "use_cpu" in config_fields:
            config_kwargs["use_cpu"] = True
        config_kwargs = {
            k: v
            for k, v in config_kwargs.items()
            if k in config_fields or k in ("output_dir", "report_to")
        }
    if cuda:
        config_kwargs["bf16" if bf16 else "fp16"] = True
    try:
        sft_config = SFTConfig(**config_kwargs)
    except TypeError as exc:
        fail(4, f"sft_config_rejected:{exc}")

    trainer_kwargs = {
        "args": sft_config,
        "train_dataset": train_ds,
        "eval_dataset": eval_ds,
    }
    init_params = inspect.signature(SFTTrainer.__init__).parameters
    if "processing_class" in init_params:
        trainer_kwargs["processing_class"] = tokenizer
    elif "tokenizer" in init_params:
        trainer_kwargs["tokenizer"] = tokenizer
    if "dataset_text_field" not in config_fields and "dataset_text_field" in init_params:
        trainer_kwargs["dataset_text_field"] = "text"
    if method in ("lora", "qlora"):
        from peft import LoraConfig

        target_modules = list(params.get("targetModules") or ["q_proj", "v_proj", "k_proj", "o_proj"])
        lora_config = LoraConfig(
            r=int(params.get("loraRank", 16)),
            lora_alpha=int(params.get("loraAlpha", 32)),
            lora_dropout=0.05,
            bias="none",
            task_type="CAUSAL_LM",
            target_modules=target_modules,
        )
        if "peft_config" in init_params:
            trainer_kwargs["peft_config"] = lora_config
        else:
            model = peft.get_peft_model(model, lora_config)

    started_wall = time.time()
    started_at = iso_utc(started_wall)
    trainer = SFTTrainer(model=model, **trainer_kwargs)
    try:
        trainer.train()
        eval_metrics = trainer.evaluate()
    except Exception as exc:  # noqa: BLE001
        fail(4, f"training_failed:{type(exc).__name__}:{exc}")
    ended_wall = time.time()
    ended_at = iso_utc(ended_wall)

    trainer.save_model(str(adapter_dir))
    tokenizer.save_pretrained(str(adapter_dir))

    training_log = []
    log_history = getattr(getattr(trainer, "state", None), "log_history", []) or []
    for entry in log_history:
        if not isinstance(entry, dict) or "loss" not in entry or "step" not in entry:
            continue
        loss = entry["loss"]
        step = entry["step"]
        if not isinstance(loss, (int, float)) or loss != loss or loss in (float("inf"), float("-inf")):
            continue
        if not isinstance(step, (int, float)) or step < 1:
            continue
        training_log.append({"step": int(step), "loss": max(0.0, float(loss))})
    if not training_log:
        fail(4, "training_log_empty")

    eval_results = []
    if isinstance(eval_metrics, dict):
        for key, value in eval_metrics.items():
            if not key.startswith("eval_"):
                continue
            if not isinstance(value, (int, float)):
                continue
            if value != value or value < 0 or value == float("inf"):
                continue
            eval_results.append({"metric": key, "value": float(value)})
    eval_loss = next((r["value"] for r in eval_results if r["metric"] == "eval_loss"), None)
    if eval_loss is None:
        fail(4, "eval_loss_missing")
    if not any(r["metric"] == "train_loss" for r in eval_results):
        eval_results.append({"metric": "train_loss", "value": float(training_log[-1]["loss"])})
    if eval_loss < 50.0 and not any(r["metric"] == "perplexity" for r in eval_results):
        eval_results.append({"metric": "perplexity", "value": float(math.exp(eval_loss))})

    trainer_args = {}
    for field_name in sorted(getattr(SFTConfig, "__dataclass_fields__", {}).keys()):
        if field_name in ("output_dir", "logging_dir"):
            continue
        value = getattr(sft_config, field_name, None)
        if value is None or isinstance(value, (bool, int, float, str)):
            trainer_args[field_name] = value
        else:
            trainer_args[field_name] = str(value)

    result = {
        "trlVersion": str(getattr(trl, "__version__", "unknown")),
        "peftVersion": str(getattr(peft, "__version__", "unknown")),
        "torchVersion": str(getattr(torch, "__version__", "unknown")),
        "trainingLog": training_log,
        "evalResults": eval_results,
        "trainerArgs": trainer_args,
        "gpuSeconds": max(0.001, ended_wall - started_wall),
        "startedAt": started_at,
        "endedAt": ended_at,
    }
    tmp = output_dir / "result.json.tmp"
    tmp.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    tmp.replace(output_dir / "result.json")
    print(json.dumps({"ok": True, "saved": str(adapter_dir), "steps": len(training_log)}))


if __name__ == "__main__":
    main()
