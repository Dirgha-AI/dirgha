"""Baseline: dispense into the first four well centres, in order."""
import json
from pathlib import Path


def main() -> None:
    cfg = json.loads((Path(__file__).resolve().parent.parent / "wells.json").read_text(encoding="utf-8"))
    targets = [[w["x"], w["y"]] for w in cfg["wells"][:4]]
    print(json.dumps({"targets": targets}))


if __name__ == "__main__":
    main()
