import json

# Negative control: fully overlapping, out-of-bounds circles must score worse.
print(json.dumps({"circles": [[0.5, 0.5, 0.9], [0.5, 0.5, 0.9]]}))
