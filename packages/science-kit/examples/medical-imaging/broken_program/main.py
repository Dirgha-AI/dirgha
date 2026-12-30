"""Broken control: all-zero mask. Must score Dice 0."""
import json

print(json.dumps({"mask": [[0] * 32 for _ in range(32)]}))
