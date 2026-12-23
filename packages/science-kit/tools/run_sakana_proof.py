"""Sakana circpack proof: import real task, run loop (command worker), sealed envelope.

Expects .tmp-test/sakana/examples/circpack to exist (sparse clone of
SakanaAI/AI-Scientist-v3). Writes the run under .tmp-test/sakana-runs/ for
sync-bring back to the laptop, where it lands in science-runs/.
"""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dirgha_science.interop import import_sakana_task
from dirgha_science.loop import run_loop

SRC = Path(".tmp-test/sakana/examples/circpack")
DEST = Path(".tmp-test/sakana-imported")
if DEST.exists():
    shutil.rmtree(DEST)
import_sakana_task(SRC, DEST)
cmd = (
    f'{sys.executable} -c "import shutil; '
    f"shutil.copytree('{DEST}/program_0/src', 'src', dirs_exist_ok=True); "
    f"shutil.copy('{DEST}/program_0/program_spec.toml', 'program_spec.toml')\""
)
result = run_loop(DEST, "command", ".tmp-test/sakana-runs",
                  key=b"sakana-proof-dev", max_steps=2, agent_command=cmd)
print(json.dumps(result, indent=2))
