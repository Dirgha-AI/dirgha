"""Broken control: targets outside the workspace, far beyond step budget."""
import json

print(json.dumps({"targets": [[500, 500], [900, 100], [-300, 700], [1000, 1000]]}))
