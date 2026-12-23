"""Sealed evaluator: score = fraction of evidence items that resolve AND quote verbatim.

Stdlib only. Loads the corpus beside this file (task root), runs the program,
and scores its evidence map: an item counts only when (paper_id, record_id)
resolves and its quote is a verbatim span (whitespace-normalised) of that
record, quote length <= 300 chars, section matches.
"""
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _norm(text: str) -> str:
    return " ".join(str(text).split())


def load_corpus() -> dict:
    index = {}
    for line in (HERE / "corpus.jsonl").read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        rec = json.loads(line)
        index[(rec["paper_id"], rec["record_id"])] = rec
    return index


def score_map(evidence_map: dict, index: dict) -> float:
    items = evidence_map.get("evidence_items") or []
    if not items:
        return 0.0
    valid = 0
    for item in items:
        rec = index.get((item.get("paper_id"), item.get("record_id")))
        if rec is None:
            continue
        quote = item.get("quote") or ""
        if not quote.strip() or len(quote) > 300:
            continue
        if item.get("section") != rec.get("section"):
            continue
        if _norm(quote) in _norm(rec.get("text", "")):
            valid += 1
    return valid / len(items)


def main() -> int:
    program = Path(sys.argv[1])
    proc = subprocess.run(
        [sys.executable, str(program / "main.py")],
        capture_output=True,
        text=True,
        timeout=30,
    )
    if proc.returncode != 0:
        print(json.dumps({"score": 0.0, "error": proc.stderr[-200:]}))
        return 2
    try:
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        evidence_map = payload.get("evidence_map", payload)
        value = score_map(evidence_map, load_corpus())
    except Exception as exc:  # malformed program output scores zero, never crashes the suite
        print(json.dumps({"score": 0.0, "error": f"unparseable output: {exc}"[:200]}))
        return 0
    print(json.dumps({"score": value}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
