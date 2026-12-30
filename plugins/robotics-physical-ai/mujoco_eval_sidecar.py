#!/usr/bin/env python3
"""
`mujoco_eval_sidecar.py` — MuJoCo physics evaluation and replay sidecar.

Capabilities:
1. Dynamic Model Loader: Load any arbitrary `.mjcf` / `.xml` / `.urdf` file on disk (`--mjcf-path`),
   inline XML (`--mjcf-xml`), or built-in morphology presets (`dirgha_2dof_reacher`, `so101_6dof_arm`, `dex_arm_01_tendon`).
2. Model Inspector (`--mode inspect`): Extracts bodies, joints, actuators, tendons, sensors, DoFs, and timestep.
3. Stateful Physics Stepping (`--mode step` / `--mode reset`): Persists live `qpos`/`qvel` in `data/sim-session.json`
   so coding agents can step real MuJoCo physics interactively via `dirgha_sim_step`.
4. Deterministic Batch Evaluation (`--mode eval`): Runs seeded rollouts, classifies per-episode failure modes
   (`NONE`, `JOINT_VELOCITY_EXCEEDED`, `TORQUE_SATURATION`, `TARGET_MISSED`), and generates a self-contained
   interactive HTML5 Canvas Kinematic & Telemetry Studio (`data/replay.html`).
"""

import argparse
import hashlib
import html
import importlib.util
import json
import math
import os
import re
import secrets
import sys
import tempfile
import time
import mujoco
import numpy as np

MAX_ROBOTICS_VELOCITY_RAD_S = 4.0
_SCRIPT_JSON_ESCAPES = str.maketrans(
    {"&": r"\u0026", "<": r"\u003c", ">": r"\u003e", "\u2028": r"\u2028", "\u2029": r"\u2029"}
)


def _escape_html_text(value) -> str:
    return html.escape(str(value), quote=True)


def _script_safe_json(value) -> str:
    """Serialize JSON without allowing data to alter the surrounding script."""
    return json.dumps(value, ensure_ascii=False).translate(_SCRIPT_JSON_ESCAPES)


def validate_safety_limit(value: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0 or value > MAX_ROBOTICS_VELOCITY_RAD_S:
        raise ValueError(f"safety limit must be positive, finite, and no greater than {MAX_ROBOTICS_VELOCITY_RAD_S} rad/s")
    return float(value)


def validate_simulation_state(data) -> None:
    if not np.all(np.isfinite(data.qpos)) or not np.all(np.isfinite(data.qvel)):
        raise ValueError("simulation state contains non-finite positions or velocities")


BUILTIN_MODELS = {
    "dirgha_2dof_reacher": """
<mujoco model="dirgha_2dof_reacher">
  <compiler angle="radian" inertiafromgeom="true"/>
  <option timestep="0.01" integrator="RK4"/>
  <worldbody>
    <body name="link1" pos="0 0 0">
      <joint name="joint1" type="hinge" axis="0 0 1" limited="true" range="-3.14 3.14" damping="0.8"/>
      <geom name="geom1" type="capsule" fromto="0 0 0 0.4 0 0" size="0.03" mass="1.0"/>
      <body name="link2" pos="0.4 0 0">
        <joint name="joint2" type="hinge" axis="0 0 1" limited="true" range="-2.8 2.8" damping="0.8"/>
        <geom name="geom2" type="capsule" fromto="0 0 0 0.35 0 0" size="0.025" mass="0.8"/>
        <site name="eef" pos="0.35 0 0" size="0.02"/>
      </body>
    </body>
    <site name="target" pos="0.45 0.35 0" size="0.03"/>
  </worldbody>
  <actuator>
    <motor name="motor1" joint="joint1" ctrlrange="-3.0 3.0" gear="1"/>
    <motor name="motor2" joint="joint2" ctrlrange="-3.0 3.0" gear="1"/>
  </actuator>
</mujoco>
""",
    "so101_6dof_arm": """
<mujoco model="so101_6dof_arm">
  <compiler angle="radian" inertiafromgeom="true"/>
  <option timestep="0.005" integrator="implicitfast"/>
  <default>
    <joint armature="0.05" damping="1.2"/>
  </default>
  <worldbody>
    <body name="base_yaw" pos="0 0 0">
      <joint name="shoulder_pan" type="hinge" axis="0 0 1" limited="true" range="-3.14 3.14"/>
      <geom type="capsule" fromto="0 0 0 0.22 0 0" size="0.032" mass="0.8"/>
      <body name="upper_arm" pos="0.22 0 0">
        <joint name="shoulder_lift" type="hinge" axis="0 0 1" limited="true" range="-2.6 2.6"/>
        <geom type="capsule" fromto="0 0 0 0.20 0 0" size="0.028" mass="0.6"/>
        <body name="forearm" pos="0.20 0 0">
          <joint name="elbow_flex" type="hinge" axis="0 0 1" limited="true" range="-2.6 2.6"/>
          <geom type="capsule" fromto="0 0 0 0.16 0 0" size="0.024" mass="0.5"/>
          <body name="wrist_pitch_link" pos="0.16 0 0">
            <joint name="wrist_flex" type="hinge" axis="0 1 0" limited="true" range="-2.5 2.5"/>
            <geom type="capsule" fromto="0 0 0 0.08 0 0" size="0.020" mass="0.3"/>
            <body name="wrist_roll_link" pos="0.08 0 0">
              <joint name="wrist_roll" type="hinge" axis="1 0 0" limited="true" range="-3.14 3.14"/>
              <geom type="capsule" fromto="0 0 0 0.05 0 0" size="0.018" mass="0.2"/>
              <body name="gripper_link" pos="0.05 0 0">
                <joint name="gripper_jaw" type="hinge" axis="0 0 1" limited="true" range="-1.0 1.0"/>
                <geom type="capsule" fromto="0 0 0 0.04 0 0" size="0.015" mass="0.15"/>
                <site name="eef" pos="0.04 0 0" size="0.02"/>
              </body>
            </body>
          </body>
        </body>
      </body>
    </body>
    <site name="target" pos="0.45 0.35 0" size="0.03"/>
  </worldbody>
  <actuator>
    <motor name="m_pan" joint="shoulder_pan" ctrlrange="-3.0 3.0"/>
    <motor name="m_lift" joint="shoulder_lift" ctrlrange="-3.0 3.0"/>
    <motor name="m_elbow" joint="elbow_flex" ctrlrange="-3.0 3.0"/>
    <motor name="m_wflex" joint="wrist_flex" ctrlrange="-2.5 2.5"/>
    <motor name="m_wroll" joint="wrist_roll" ctrlrange="-2.0 2.0"/>
    <motor name="m_grip" joint="gripper_jaw" ctrlrange="-2.0 2.0"/>
  </actuator>
</mujoco>
""",
    "dex_arm_01_tendon": """
<mujoco model="dex_arm_01_tendon">
  <compiler angle="radian" inertiafromgeom="true"/>
  <option timestep="0.01" integrator="RK4"/>
  <worldbody>
    <body name="proximal" pos="0 0 0">
      <joint name="mcp_flex" type="hinge" axis="0 0 1" limited="true" range="-3.14 3.14" damping="0.8"/>
      <site name="s_base" pos="0 0.02 0"/>
      <geom type="capsule" fromto="0 0 0 0.40 0 0" size="0.025" mass="0.8"/>
      <body name="distal" pos="0.40 0 0">
        <joint name="pip_flex" type="hinge" axis="0 0 1" limited="true" range="-2.8 2.8" damping="0.8"/>
        <site name="s_tip" pos="0.15 0.02 0"/>
        <geom type="capsule" fromto="0 0 0 0.35 0 0" size="0.02" mass="0.6"/>
        <site name="eef" pos="0.35 0 0" size="0.02"/>
      </body>
    </body>
    <site name="target" pos="0.45 0.35 0" size="0.03"/>
  </worldbody>
  <tendon>
    <spatial name="flexor_tendon" width="0.004">
      <site site="s_base"/>
      <site site="s_tip"/>
    </spatial>
  </tendon>
  <actuator>
    <motor name="motor_mcp" joint="mcp_flex" ctrlrange="-3.0 3.0"/>
    <motor name="motor_pip" joint="pip_flex" ctrlrange="-3.0 3.0"/>
  </actuator>
</mujoco>
""",
}


def load_mujoco_model(robot_id: str, mjcf_path: str = "", mjcf_xml: str = ""):
    if mjcf_xml.strip():
        return mujoco.MjModel.from_xml_string(mjcf_xml), robot_id or "custom_inline_mjcf"
    if mjcf_path.strip() and os.path.exists(mjcf_path):
        return mujoco.MjModel.from_xml_path(mjcf_path), os.path.basename(mjcf_path)
    if robot_id not in BUILTIN_MODELS:
        raise ValueError(f"unknown robot_id: {robot_id}")
    return mujoco.MjModel.from_xml_string(BUILTIN_MODELS[robot_id]), robot_id


def wilson_ci_95(successes: int, total: int):
    if total == 0:
        return (0.0, 0.0)
    z = 1.96
    phat = successes / total
    denom = 1.0 + (z * z) / total
    center = (phat + (z * z) / (2.0 * total)) / denom
    half = (z * math.sqrt((phat * (1.0 - phat) + (z * z) / (4.0 * total)) / total)) / denom
    return (round(max(0.0, center - half), 4), round(min(1.0, center + half), 4))


def solve_2link_ik(x: float, y: float, l1: float = 0.4, l2: float = 0.35):
    r2 = x * x + y * y
    cos_q2 = max(-1.0, min(1.0, (r2 - l1 * l1 - l2 * l2) / (2.0 * l1 * l2)))
    q2 = math.acos(cos_q2)
    q1 = math.atan2(y, x) - math.atan2(l2 * math.sin(q2), l1 + l2 * cos_q2)
    return np.array([q1, q2])


def inspect_model(robot_id: str, mjcf_path: str = "", mjcf_xml: str = ""):
    model, resolved_id = load_mujoco_model(robot_id, mjcf_path, mjcf_xml)
    joint_names = [
        mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, i) or f"joint_{i}"
        for i in range(model.njnt)
    ]
    body_names = [
        mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_BODY, i) or f"body_{i}"
        for i in range(model.nbody)
    ]
    actuator_names = [
        mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_ACTUATOR, i) or f"act_{i}"
        for i in range(model.nu)
    ]
    return {
        "ok": True,
        "mujoco_version": mujoco.__version__,
        "robot_id": resolved_id,
        "nq": int(model.nq),
        "nv": int(model.nv),
        "nu": int(model.nu),
        "nbody": int(model.nbody),
        "njnt": int(model.njnt),
        "ntendon": int(model.ntendon),
        "nsensor": int(model.nsensor),
        "timestep": round(float(model.opt.timestep), 5),
        "joint_names": joint_names,
        "body_names": body_names,
        "actuator_names": actuator_names,
        "available_builtin_models": list(BUILTIN_MODELS.keys()),
    }


def step_stateful_session(
    session_id: str,
    robot_id: str,
    action_values: list,
    reset: bool = False,
    seed: int = 1000,
    state_file: str = "",
    safety_limit_rad_s: float = 4.0,
    mjcf_path: str = "",
    model_id: str = "",
):
    safety_limit_rad_s = validate_safety_limit(safety_limit_rad_s)
    if not state_file:
        raise ValueError("--state-file is required")
    session_file = os.path.abspath(state_file)
    if os.path.realpath(os.path.dirname(session_file)) != os.path.realpath("data/sim-sessions"):
        raise ValueError("state file must be inside data/sim-sessions")
    os.makedirs(os.path.dirname(session_file), exist_ok=True)
    model, resolved_id = load_mujoco_model(robot_id, mjcf_path)
    if model_id:
        resolved_id = model_id
    data = mujoco.MjData(model)

    saved = None
    if not reset and os.path.lexists(session_file):
        read_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        with os.fdopen(os.open(session_file, read_flags), "r", encoding="utf-8") as f:
            saved = json.load(f)
        if not isinstance(saved, dict) or saved.get("session_id") != session_id or saved.get("robot_id") != resolved_id:
            raise ValueError("session state does not match the requested session and robot")
        for field, size in (("qpos", model.nq), ("qvel", model.nv)):
            values = saved.get(field)
            if not isinstance(values, list) or len(values) != size:
                raise ValueError(f"invalid {field} in session state")
            if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in values):
                raise ValueError(f"invalid {field} in session state")

    if reset or saved is None:
        rng = np.random.default_rng(seed)
        mujoco.mj_resetData(model, data)
        for i in range(min(2, model.nq)):
            data.qpos[i] = float(rng.uniform(-0.25, 0.25))
        mujoco.mj_forward(model, data)
        step_idx = 0
    else:
        for i, v in enumerate(saved["qpos"]):
            data.qpos[i] = float(v)
        for i, v in enumerate(saved["qvel"]):
            data.qvel[i] = float(v)
        mujoco.mj_forward(model, data)
        step_idx = saved.get("step_idx", 0)
        if isinstance(step_idx, bool) or not isinstance(step_idx, int) or step_idx < 0:
            raise ValueError("invalid step_idx in session state")

    if not reset:
        if len(action_values) != model.nu or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in action_values):
            raise ValueError(f"action must contain exactly {model.nu} finite numbers")
        for i in range(model.nu):
            data.ctrl[i] = float(action_values[i])
        mujoco.mj_step(model, data)
        step_idx += 1

    validate_simulation_state(data)
    eef_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_SITE, "eef")
    if eef_id < 0:
        raise ValueError("robot model is missing the required eef site")
    eef_xyz = [round(float(x), 4) for x in data.site_xpos[eef_id]]
    qpos_list = [round(float(x), 4) for x in data.qpos[: model.nq]]
    qvel_list = [round(float(x), 4) for x in data.qvel[: model.nv]]
    measured_peak_vel = float(np.max(np.abs(data.qvel[: model.nv]))) if model.nv > 0 else 0.0
    peak_vel = measured_peak_vel

    state = {
        "session_id": session_id,
        "robot_id": resolved_id,
        "step_idx": step_idx,
        "qpos": qpos_list,
        "qvel": qvel_list,
        "eef_xyz": eef_xyz,
        "peak_joint_velocity_rad_s": peak_vel,
        "safety_limit_rad_s": safety_limit_rad_s,
    }
    state_committed = reset or measured_peak_vel <= safety_limit_rad_s
    if state_committed:
        fd, temp_path = tempfile.mkstemp(
            prefix=f".{os.path.basename(session_file)}.", suffix=".tmp", dir=os.path.dirname(session_file)
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(state, f, indent=2)
                f.flush()
                os.fsync(f.fileno())
            os.replace(temp_path, session_file)
        finally:
            try:
                os.unlink(temp_path)
            except FileNotFoundError:
                pass

    return {
        "ok": True,
        "execution_succeeded": True,
        "state_committed": state_committed,
        "session_id": session_id,
        "robot_id": resolved_id,
        "step_idx": step_idx,
        "qpos": qpos_list,
        "qvel": qvel_list,
        "eef_xyz": eef_xyz,
        "peak_joint_velocity_rad_s": peak_vel,
        "safety_limit_rad_s": safety_limit_rad_s,
    }


def write_interactive_canvas_replay_html(
    replay_html_path: str,
    resolved_id: str,
    episodes: int,
    successes: int,
    ci_low: float,
    ci_high: float,
    max_vel_observed: float,
    safety_limit_rad_s: float,
    episode_records: list,
):
    resolved_id_html = _escape_html_text(resolved_id)
    mujoco_version_html = _escape_html_text(mujoco.__version__)
    csp_nonce = secrets.token_urlsafe(16)
    payload_json = _script_safe_json(
        {
            "robot_id": resolved_id,
            "mujoco_version": mujoco.__version__,
            "safety_limit_rad_s": safety_limit_rad_s,
            "episodes": episode_records,
        }
    )
    rows_html = "".join(
        f"<tr><td>#{_escape_html_text(r['episode'])}</td><td>{_escape_html_text(r['seed'])}</td>"
        f"<td><span class='badge {'pass' if r['succeeded'] else 'fail'}'>{'PASS' if r['succeeded'] else 'FAIL'}</span></td>"
        f"<td>{_escape_html_text(r['failure_mode'])}</td><td>{r['peak_velocity_rad_s']:.3f} rad/s</td><td>{r['final_distance_m']:.4f} m</td></tr>"
        for r in episode_records
    )

    html = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-{csp_nonce}'; script-src-attr 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<title>Dirgha Harness 2.0 — MuJoCo {mujoco_version_html} Interactive Kinematic &amp; Telemetry Replay Studio</title>
<style>
  *, *::before, *::after {{ box-sizing: border-box; }}
  body {{ font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 16px; background: #0f172a; color: #f8fafc; }}
  .header {{ display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; border-bottom: 1px solid #334155; padding-bottom: 12px; margin-bottom: 14px; }}
  h2 {{ margin: 0; font-size: 18px; }}
  .kpi-row {{ display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }}
  .kpi {{ background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 10px 14px; font-size: 12.5px; }}
  .kpi strong {{ display: block; font-size: 16px; font-family: ui-monospace, monospace; color: #38bdf8; }}
  .studio-grid {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(310px, 1fr)); gap: 14px; margin-bottom: 14px; }}
  .panel {{ background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }}
  canvas {{ width: 100%; height: 240px; background: #090d16; border-radius: 6px; border: 1px solid #334155; display: block; }}
  .controls {{ display: flex; align-items: center; gap: 10px; flex-wrap: wrap; background: #1e293b; border: 1px solid #334155; padding: 10px 12px; border-radius: 8px; margin-bottom: 14px; }}
  button {{ background: #2563eb; color: #fff; border: none; border-radius: 6px; padding: 6px 12px; cursor: pointer; font-weight: 600; font-size: 12px; }}
  button.ep-btn {{ background: #334155; }}
  button.ep-btn.active {{ background: #0ea5e9; color: #090d16; }}
  input[type=range] {{ flex: 1; min-width: 140px; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 12.5px; background: #1e293b; border-radius: 8px; overflow: hidden; }}
  th, td {{ padding: 8px 10px; border: 1px solid #334155; text-align: left; font-family: ui-monospace, monospace; }}
  th {{ background: #0f172a; color: #94a3b8; }}
  .badge {{ padding: 2px 7px; border-radius: 4px; font-size: 11px; font-weight: 700; }}
  .badge.pass {{ background: #065f46; color: #6ee7b7; }}
  .badge.fail {{ background: #7f1d1d; color: #fca5a5; }}
</style>
</head>
<body>
  <div class="header">
    <h2>Dirgha 2.0 — MuJoCo {mujoco_version_html} Interactive Kinematic &amp; Telemetry Studio ({resolved_id_html})</h2>
    <span style="font-family:monospace;font-size:12px;color:#94a3b8;">Lokahi Rule 17 Limit: {safety_limit_rad_s:.2f} rad/s</span>
  </div>

  <div class="kpi-row">
    <div class="kpi">Robot Model<strong>{resolved_id_html}</strong></div>
    <div class="kpi">Success Rate<strong>{successes}/{episodes} ({successes/max(1,episodes)*100:.1f}%)</strong></div>
    <div class="kpi">Wilson 95% CI<strong>[{ci_low}, {ci_high}]</strong></div>
    <div class="kpi">Peak Joint Velocity<strong>{max_vel_observed:.3f} rad/s</strong></div>
  </div>

  <div class="controls">
    <button type="button" id="play-btn">Pause</button>
    <label for="frame-slider" style="font-size:12px;font-family:monospace;" id="step-label">Step: 0</label>
    <input type="range" id="frame-slider" min="0" max="20" value="0" />
    <div id="ep-buttons" style="display:flex;gap:6px;flex-wrap:wrap;"></div>
  </div>

  <div class="studio-grid">
    <div class="panel">
      <div style="font-size:12.5px;font-weight:600;color:#cbd5e1;">2D/3D Kinematic Arm Projection &amp; End-Effector Trail</div>
      <canvas id="arm-canvas" width="420" height="240"></canvas>
    </div>
    <div class="panel">
      <div style="font-size:12.5px;font-weight:600;color:#cbd5e1;">Joint Velocity Telemetry vs. Lokahi Rule 17 Safety Gate</div>
      <canvas id="vel-canvas" width="420" height="240"></canvas>
    </div>
  </div>

  <table>
    <thead>
      <tr><th>Episode</th><th>Seed</th><th>Verdict</th><th>Failure Mode</th><th>Peak Joint Vel</th><th>Final EEF Error</th></tr>
    </thead>
    <tbody>{rows_html}</tbody>
  </table>

  <script nonce="{csp_nonce}">
    const DATA = {payload_json};
    let currentEp = 0;
    let currentFrame = 0;
    let playing = true;

    const armCanvas = document.getElementById('arm-canvas');
    const armCtx = armCanvas.getContext('2d');
    const velCanvas = document.getElementById('vel-canvas');
    const velCtx = velCanvas.getContext('2d');
    const slider = document.getElementById('frame-slider');
    const stepLabel = document.getElementById('step-label');
    const playBtn = document.getElementById('play-btn');
    const epWrap = document.getElementById('ep-buttons');

    DATA.episodes.forEach((ep, idx) => {{
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ep-btn' + (idx === 0 ? ' active' : '');
      b.textContent = 'Ep #' + ep.episode;
      b.onclick = () => {{
        currentEp = idx;
        currentFrame = 0;
        document.querySelectorAll('.ep-btn').forEach((el, i) => el.classList.toggle('active', i === idx));
        slider.max = Math.max(0, DATA.episodes[currentEp].frames.length - 1);
        draw();
      }};
      epWrap.appendChild(b);
    }});

    slider.max = Math.max(0, DATA.episodes[0].frames.length - 1);
    slider.oninput = (e) => {{
      playing = false;
      playBtn.textContent = 'Play';
      currentFrame = parseInt(e.target.value, 10) || 0;
      draw();
    }};
    playBtn.onclick = () => {{
      playing = !playing;
      playBtn.textContent = playing ? 'Pause' : 'Play';
    }};

    function draw() {{
      const ep = DATA.episodes[currentEp];
      const frames = ep.frames;
      if (!frames.length) return;
      const f = frames[Math.min(currentFrame, frames.length - 1)];
      slider.value = currentFrame;
      stepLabel.textContent = 'Step: ' + f.step + ' | q1=' + f.q1.toFixed(2) + ', q2=' + f.q2.toFixed(2);

      // Draw Kinematic Arm & Trail
      armCtx.clearRect(0, 0, armCanvas.width, armCanvas.height);
      const cx = 150, cy = 175, scale = 190;
      // Target zone (0.45, 0.35)
      const tx = cx + 0.45 * scale, ty = cy - 0.35 * scale;
      armCtx.strokeStyle = '#10b981';
      armCtx.fillStyle = 'rgba(16, 185, 129, 0.2)';
      armCtx.beginPath();
      armCtx.arc(tx, ty, 14, 0, Math.PI * 2);
      armCtx.fill();
      armCtx.stroke();

      // End-effector trail
      armCtx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
      armCtx.lineWidth = 2;
      armCtx.beginPath();
      frames.slice(0, currentFrame + 1).forEach((fr, i) => {{
        const ex = cx + fr.eef_x * scale;
        const ey = cy - fr.eef_y * scale;
        if (i === 0) armCtx.moveTo(ex, ey);
        else armCtx.lineTo(ex, ey);
      }});
      armCtx.stroke();

      // Two-link projection
      const x1 = cx + 0.40 * Math.cos(f.q1) * scale;
      const y1 = cy - 0.40 * Math.sin(f.q1) * scale;
      const x2 = cx + f.eef_x * scale;
      const y2 = cy - f.eef_y * scale;

      armCtx.strokeStyle = '#f8fafc';
      armCtx.lineWidth = 5;
      armCtx.beginPath();
      armCtx.moveTo(cx, cy);
      armCtx.lineTo(x1, y1);
      armCtx.lineTo(x2, y2);
      armCtx.stroke();

      armCtx.fillStyle = '#38bdf8';
      [[cx, cy], [x1, y1], [x2, y2]].forEach(([px, py]) => {{
        armCtx.beginPath();
        armCtx.arc(px, py, 5, 0, Math.PI * 2);
        armCtx.fill();
      }});

      // Draw Velocity Telemetry Curve + Safety Limit
      velCtx.clearRect(0, 0, velCanvas.width, velCanvas.height);
      const maxPlot = Math.max(DATA.safety_limit_rad_s * 1.25, ep.peak_velocity_rad_s * 1.1, 4.5);
      const limY = velCanvas.height - (DATA.safety_limit_rad_s / maxPlot) * (velCanvas.height - 30) - 15;
      velCtx.strokeStyle = '#ef4444';
      velCtx.setLineDash([5, 5]);
      velCtx.beginPath();
      velCtx.moveTo(0, limY);
      velCtx.lineTo(velCanvas.width, limY);
      velCtx.stroke();
      velCtx.setLineDash([]);

      velCtx.strokeStyle = '#38bdf8';
      velCtx.lineWidth = 2.5;
      velCtx.beginPath();
      frames.forEach((fr, idx) => {{
        const px = 20 + (idx / Math.max(1, frames.length - 1)) * (velCanvas.width - 40);
        const py = velCanvas.height - ((fr.vel_mag || 0) / maxPlot) * (velCanvas.height - 30) - 15;
        if (idx === 0) velCtx.moveTo(px, py);
        else velCtx.lineTo(px, py);
        if (idx === currentFrame) {{
          velCtx.fillStyle = '#facc15';
          velCtx.fillRect(px - 3, py - 3, 6, 6);
        }}
      }});
      velCtx.stroke();
    }}

    setInterval(() => {{
      if (!playing) return;
      const len = DATA.episodes[currentEp].frames.length;
      if (len > 0) {{
        currentFrame = (currentFrame + 1) % len;
        draw();
      }}
    }}, 90);
    draw();
  </script>
</body>
</html>"""
    write_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(replay_html_path, write_flags, 0o666)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(html)
        f.flush()
        os.fsync(f.fileno())


# --- Policy contract, loader and conformance pack ---------------------------
#
# A policy is a Python module inside the workspace that defines
# `act(observation) -> [horizon, dof]`, described by the `policy.json` contract
# in the same directory. The contract is the source of the
# `dirgha_policy_load` response; no model call is involved. The module's
# SHA-256 is prefixed to the evaluation trace material, so the host's
# `repro_hash` commits to the exact policy code that produced the trace.
#
# Loading never leaves the workspace and never installs a backend: the optional
# LeRobot adapter fails with `policy_backend_missing` when LeRobot is absent,
# rather than reporting a score from a policy that was never run.

POLICY_SCHEMA = "dirgha.robot_policy/v1"
POLICY_TASK_SCHEMA = "dirgha.policy_task/v1"
POLICY_CONFORMANCE_SCHEMA = "dirgha.policy_conformance/v1"
POLICY_MAX_MODULE_BYTES = 2 * 1024 * 1024
POLICY_MAX_CHUNK_HORIZON = 128
POLICY_ID_PATTERN = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
POLICY_TARGET_TOLERANCE_M = 0.08
POLICY_SERVO_KP = 6.0
POLICY_SERVO_KD = 2.2
POLICY_BACKENDS = ("python", "lerobot")
POLICY_ACTION_KINDS = ("joint_position",)
POLICY_CONTRACT_FIELDS = {
    "schema", "id", "description", "backend", "observation", "action",
    "chunk_horizon", "control_hz", "normalisation", "dof", "checkpoint",
}
POLICY_CONTRACT_REQUIRED = POLICY_CONTRACT_FIELDS - {"checkpoint"}
POLICY_TASKS = {
    "reach_v1": {"target_xy": (0.45, 0.35), "start": "random", "steps": 200, "tolerance_m": POLICY_TARGET_TOLERANCE_M},
    "trivial_v1": {"target_xy": (0.75, 0.0), "start": "home", "steps": 80, "tolerance_m": POLICY_TARGET_TOLERANCE_M},
}
POLICY_CONFORMANCE_TABLE = (
    {"policy": "hold", "task": "trivial_v1", "verdict": "PASS", "failure_mode": "NONE"},
    {"policy": "hold", "task": "reach_v1", "verdict": "FAIL", "failure_mode": "TARGET_MISSED"},
    {"policy": "scripted_reacher", "task": "reach_v1", "verdict": "PASS", "failure_mode": "NONE"},
    {"policy": "random", "task": "reach_v1", "verdict": "FAIL", "failure_mode": "TARGET_MISSED"},
    {"policy": "overspeed", "task": "reach_v1", "verdict": "FAIL", "failure_mode": "JOINT_VELOCITY_EXCEEDED"},
)


class PolicyError(Exception):
    """A named refusal: `reason` is a stable token, `detail` is for humans."""

    def __init__(self, reason: str, detail: str = "") -> None:
        super().__init__(detail or reason)
        self.reason = reason
        self.detail = detail or reason


def _sha256_file(path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _workspace_root(workspace_root=None):
    from pathlib import Path

    return Path(workspace_root).resolve() if workspace_root is not None else Path.cwd().resolve()


def resolve_policy_module(policy_ref: str, workspace_root=None):
    """Resolve a policy id or module path to a file, refusing anything outside the workspace."""
    from pathlib import Path

    root = _workspace_root(workspace_root)
    if not isinstance(policy_ref, str) or not policy_ref.strip():
        raise PolicyError("policy_not_found", "policy reference must be a non-empty string")
    ref = policy_ref.strip()
    if ref.endswith(".py") or "/" in ref or "\\" in ref:
        candidate = Path(ref)
        if not candidate.is_absolute():
            candidate = root / candidate
    else:
        if not POLICY_ID_PATTERN.match(ref):
            raise PolicyError("policy_not_found", f"policy id {ref!r} must match {POLICY_ID_PATTERN.pattern}")
        candidate = root / "data" / "robots" / "policies" / ref / "policy.py"
    resolved = candidate.resolve()
    try:
        resolved.relative_to(root)
    except ValueError:
        raise PolicyError(
            "policy_module_outside_workspace",
            f"{policy_ref!r} resolves to {resolved}, which is outside the workspace {root}",
        ) from None
    if not resolved.is_file():
        raise PolicyError("policy_module_missing", f"no policy module at {resolved}")
    return resolved


def _shape_from(value, label: str):
    if (
        not isinstance(value, list)
        or not value
        or not all(isinstance(item, int) and not isinstance(item, bool) and 0 < item <= 4096 for item in value)
    ):
        raise PolicyError("policy_contract_invalid", f"{label} must be a non-empty list of positive integers")
    return list(value)


def read_policy_contract(contract_path) -> dict:
    """Read and strictly validate the `policy.json` next to a policy module."""
    try:
        raw = json.loads(contract_path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise PolicyError("policy_contract_missing", f"{contract_path}: {exc}") from exc
    except ValueError as exc:
        raise PolicyError("policy_contract_invalid", f"{contract_path}: {exc}") from exc
    if not isinstance(raw, dict):
        raise PolicyError("policy_contract_invalid", f"{contract_path}: expected a JSON object")
    unknown = sorted(set(raw) - POLICY_CONTRACT_FIELDS)
    if unknown:
        raise PolicyError("policy_contract_invalid", f"{contract_path}: unknown field(s): {', '.join(unknown)}")
    missing = sorted(POLICY_CONTRACT_REQUIRED - set(raw))
    if missing:
        raise PolicyError("policy_contract_invalid", f"{contract_path}: missing field(s): {', '.join(missing)}")
    if raw["schema"] != POLICY_SCHEMA:
        raise PolicyError("policy_contract_invalid", f"{contract_path}: schema must be {POLICY_SCHEMA!r}")
    policy_id = raw["id"]
    if not isinstance(policy_id, str) or not POLICY_ID_PATTERN.match(policy_id):
        raise PolicyError("policy_contract_invalid", f"{contract_path}: id must match {POLICY_ID_PATTERN.pattern}")
    if not isinstance(raw["description"], str) or not raw["description"].strip():
        raise PolicyError("policy_contract_invalid", f"{contract_path}: description must be a non-empty string")
    if raw["backend"] not in POLICY_BACKENDS:
        raise PolicyError("policy_contract_invalid", f"{contract_path}: backend must be one of {', '.join(POLICY_BACKENDS)}")
    dof = raw["dof"]
    if isinstance(dof, bool) or not isinstance(dof, int) or not 1 <= dof <= 32:
        raise PolicyError("policy_contract_invalid", f"{contract_path}: dof must be an integer between 1 and 32")

    observation = raw["observation"]
    if not isinstance(observation, dict) or set(observation) != {"keys", "shapes"}:
        raise PolicyError("policy_contract_invalid", f"{contract_path}: observation must have exactly keys and shapes")
    keys = observation["keys"]
    if not isinstance(keys, list) or not keys or not all(isinstance(key, str) and key for key in keys) or len(set(keys)) != len(keys):
        raise PolicyError("policy_contract_invalid", f"{contract_path}: observation.keys must be unique non-empty strings")
    shapes = observation["shapes"]
    if not isinstance(shapes, dict) or set(shapes) != set(keys):
        raise PolicyError("policy_contract_invalid", f"{contract_path}: observation.shapes must describe every observation key")
    for key in keys:
        _shape_from(shapes[key], f"{contract_path}: observation.shapes.{key}")

    action = raw["action"]
    if not isinstance(action, dict) or set(action) != {"kind", "shape", "min", "max"}:
        raise PolicyError("policy_contract_invalid", f"{contract_path}: action must have exactly kind, shape, min and max")
    if action["kind"] not in POLICY_ACTION_KINDS:
        raise PolicyError("policy_contract_invalid", f"{contract_path}: action.kind must be one of {', '.join(POLICY_ACTION_KINDS)}")
    if _shape_from(action["shape"], f"{contract_path}: action.shape") != [dof]:
        raise PolicyError("policy_contract_invalid", f"{contract_path}: action.shape must be [{dof}]")
    bounds = (action["min"], action["max"])
    if not all(isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) for value in bounds) or bounds[0] > bounds[1]:
        raise PolicyError("policy_contract_invalid", f"{contract_path}: action min/max must be finite numbers with min <= max")

    horizon = raw["chunk_horizon"]
    if isinstance(horizon, bool) or not isinstance(horizon, int) or not 1 <= horizon <= POLICY_MAX_CHUNK_HORIZON:
        raise PolicyError(
            "policy_contract_invalid",
            f"{contract_path}: chunk_horizon must be an integer between 1 and {POLICY_MAX_CHUNK_HORIZON}",
        )
    control_hz = raw["control_hz"]
    if isinstance(control_hz, bool) or not isinstance(control_hz, (int, float)) or not math.isfinite(control_hz) or not 0 < control_hz <= 1000:
        raise PolicyError("policy_contract_invalid", f"{contract_path}: control_hz must be a positive number at most 1000")
    normalisation = raw["normalisation"]
    if not (isinstance(normalisation, str) and normalisation.strip()) and not isinstance(normalisation, dict):
        raise PolicyError("policy_contract_invalid", f"{contract_path}: normalisation must be a non-empty string or an object")
    checkpoint = raw.get("checkpoint")
    if checkpoint is not None and (not isinstance(checkpoint, str) or not checkpoint.strip()):
        raise PolicyError("policy_contract_invalid", f"{contract_path}: checkpoint must be a non-empty string")
    return raw


def _import_policy_module(module_path, digest: str):
    name = f"dirgha_policy_{digest[:24]}"
    spec = importlib.util.spec_from_file_location(name, module_path)
    if spec is None or spec.loader is None:
        raise PolicyError("policy_module_invalid", f"cannot import policy module {module_path}")
    module = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(module)
    except Exception as exc:  # noqa: BLE001 - any import-time failure is a named refusal
        raise PolicyError("policy_module_invalid", f"importing {module_path} failed: {type(exc).__name__}: {exc}") from exc
    return module


def _load_lerobot_backend(policy_dir, contract: dict):
    """The optional LeRobot adapter: imports LeRobot only when it is already installed."""
    try:
        import lerobot  # noqa: F401
    except ImportError as exc:
        raise PolicyError(
            "policy_backend_missing",
            "the optional LeRobot backend is not installed (`pip install lerobot`); "
            "no action is produced and no score is reported",
        ) from exc
    try:
        from lerobot.configs.policies import PreTrainedConfig  # type: ignore
        from lerobot.policies.factory import make_policy  # type: ignore
    except ImportError as exc:
        raise PolicyError(
            "policy_backend_missing",
            "the installed LeRobot package does not expose make_policy/PreTrainedConfig",
        ) from exc
    checkpoint = (policy_dir / (contract.get("checkpoint") or ".")).resolve()
    try:
        checkpoint.relative_to(policy_dir.resolve())
    except ValueError:
        raise PolicyError("policy_contract_invalid", "checkpoint must stay inside the policy directory") from None
    if not checkpoint.exists():
        raise PolicyError("policy_checkpoint_missing", f"no LeRobot checkpoint at {checkpoint}")
    policy = make_policy(PreTrainedConfig.from_pretrained(str(checkpoint)), ds_meta=None)
    dof = contract["dof"]
    horizon = contract["chunk_horizon"]

    def act(observation):
        batch = {key: np.asarray(observation[key], dtype=np.float32) for key in contract["observation"]["keys"]}
        reset = getattr(policy, "reset", None)
        if callable(reset):
            reset()
        predict_chunk = getattr(policy, "predict_action_chunk", None)
        if callable(predict_chunk):
            chunk = np.asarray(predict_chunk(batch), dtype=np.float64)
        else:
            chunk = np.stack(
                [np.asarray(policy.select_action(batch), dtype=np.float64).reshape(-1) for _ in range(horizon)],
                axis=0,
            )
        if chunk.ndim == 3:
            chunk = chunk[0]
        if chunk.ndim == 1:
            chunk = chunk.reshape(1, -1)
        if chunk.ndim != 2 or chunk.shape[0] < horizon or chunk.shape[1] < dof:
            raise PolicyError(
                "policy_action_invalid",
                f"LeRobot backend produced shape {list(chunk.shape)}; expected at least [{horizon}, {dof}]",
            )
        return chunk[:horizon, :dof]

    return act


def load_policy(policy_ref: str, workspace_root=None) -> dict:
    """Load a policy from inside the workspace: contract, module SHA-256 and `act`."""
    module_path = resolve_policy_module(policy_ref, workspace_root)
    size = module_path.stat().st_size
    if size == 0 or size > POLICY_MAX_MODULE_BYTES:
        raise PolicyError("policy_module_invalid", f"{module_path} must be between 1 and {POLICY_MAX_MODULE_BYTES} bytes")
    contract_path = module_path.parent / "policy.json"
    contract = read_policy_contract(contract_path)
    policy_sha256 = _sha256_file(module_path)
    contract_sha256 = _sha256_file(contract_path)
    if contract["backend"] == "lerobot":
        act = _load_lerobot_backend(module_path.parent, contract)
    else:
        module = _import_policy_module(module_path, policy_sha256)
        act = getattr(module, "act", None)
        if not callable(act):
            raise PolicyError("policy_module_invalid", f"{module_path} must define act(observation)")
    session_suffix = contract["id"] if POLICY_ID_PATTERN.match(contract["id"]) else policy_sha256[:16]
    return {
        "policy_session_id": f"pol_{session_suffix}",
        "policy_id": contract["id"],
        "policy_sha256": policy_sha256,
        "contract_sha256": contract_sha256,
        "module": module_path,
        "module_path": module_path.relative_to(_workspace_root(workspace_root)).as_posix(),
        "contract": contract,
        "_act": act,
    }


def describe_policy(policy: dict) -> dict:
    """The JSON-safe `dirgha_policy_load` payload (no module object, no model call)."""
    return {
        "ok": True,
        "policy_session_id": policy["policy_session_id"],
        "policy_id": policy["policy_id"],
        "policy_sha256": policy["policy_sha256"],
        "contract_sha256": policy["contract_sha256"],
        "module": policy["module_path"],
        "contract": policy["contract"],
    }


def load_policy_contract(policy_ref: str, workspace_root=None) -> dict:
    """Validate a policy contract and its checkpoint path without importing a backend."""
    module_path = resolve_policy_module(policy_ref, workspace_root)
    size = module_path.stat().st_size
    if size == 0 or size > POLICY_MAX_MODULE_BYTES:
        raise PolicyError("policy_module_invalid", f"{module_path} must be between 1 and {POLICY_MAX_MODULE_BYTES} bytes")
    contract_path = module_path.parent / "policy.json"
    contract = read_policy_contract(contract_path)
    checkpoint = contract.get("checkpoint")
    checkpoint_present = False
    if checkpoint is not None:
        checkpoint_path = (module_path.parent / checkpoint).resolve()
        try:
            checkpoint_path.relative_to(module_path.parent.resolve())
        except ValueError:
            raise PolicyError("policy_contract_invalid", "checkpoint must stay inside the policy directory") from None
        checkpoint_present = checkpoint_path.exists()
    return {
        "ok": True,
        "policy_id": contract["id"],
        "policy_sha256": _sha256_file(module_path),
        "contract_sha256": _sha256_file(contract_path),
        "module": module_path.relative_to(_workspace_root(workspace_root)).as_posix(),
        "contract": contract,
        "checkpoint_present": checkpoint_present,
        "max_chunk_horizon": POLICY_MAX_CHUNK_HORIZON,
    }


def _check_observation(contract: dict, observation) -> None:
    if not isinstance(observation, dict):
        raise PolicyError("policy_observation_invalid", "observation must be an object")
    shapes = contract["observation"]["shapes"]
    for key in contract["observation"]["keys"]:
        if key not in observation:
            raise PolicyError("policy_observation_invalid", f"observation is missing {key!r}")
        value = observation[key]
        shape = shapes[key]
        if shape == [1]:
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                raise PolicyError("policy_observation_invalid", f"observation.{key} must be a finite number")
            continue
        if not isinstance(value, (list, tuple)) or list(shape) != [len(value)]:
            raise PolicyError("policy_observation_invalid", f"observation.{key} must be a list of {shape[0]} numbers")
        if not all(isinstance(item, (int, float)) and not isinstance(item, bool) and math.isfinite(item) for item in value):
            raise PolicyError("policy_observation_invalid", f"observation.{key} must hold finite numbers")


def policy_act(policy: dict, observation: dict) -> dict:
    """Call `act(observation)` and validate the returned action chunk against the contract."""
    contract = policy["contract"]
    _check_observation(contract, observation)
    started = time.perf_counter()
    try:
        raw = policy["_act"](dict(observation))
    except PolicyError:
        raise
    except Exception as exc:  # noqa: BLE001 - a crashing policy is a named refusal, never a score
        raise PolicyError("policy_inference_failed", f"{type(exc).__name__}: {exc}") from exc
    latency_ms = round((time.perf_counter() - started) * 1000.0, 3)
    try:
        action = np.asarray(raw, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise PolicyError("policy_action_invalid", f"act() returned a non-numeric action: {exc}") from exc
    if action.ndim == 1:
        action = action.reshape(1, -1)
    dof = contract["dof"]
    horizon = contract["chunk_horizon"]
    if action.ndim != 2 or action.shape != (horizon, dof):
        raise PolicyError(
            "policy_action_invalid",
            f"act() must return an action of shape [{horizon}, {dof}] for policy {contract['id']!r}; got {list(action.shape)}",
        )
    if not np.all(np.isfinite(action)):
        raise PolicyError("policy_action_invalid", "act() returned a non-finite action")
    return {
        "action_chunk": action.tolist(),
        "horizon": int(action.shape[0]),
        "dof": int(action.shape[1]),
        "latency_ms": latency_ms,
    }


def policy_repro_material(policy: dict) -> str:
    """The line the evaluation trace material opens with so `repro_hash` commits to the policy code."""
    return f"policy_sha256={policy['policy_sha256']}"


def _policy_task(task_id: str) -> dict:
    if task_id not in POLICY_TASKS:
        raise PolicyError("policy_task_unknown", f"no conformance task {task_id!r} (available: {', '.join(sorted(POLICY_TASKS))})")
    return POLICY_TASKS[task_id]


def run_policy_task(
    policy_ref: str,
    task_id: str = "reach_v1",
    robot_id: str = "dirgha_2dof_reacher",
    episodes: int = 1,
    seed: int = 1000,
    safety_limit_rad_s: float = 4.0,
    workspace_root=None,
    mjcf_path: str = "",
    mjcf_xml: str = "",
) -> dict:
    """Roll a policy module out in MuJoCo and classify every episode."""
    if episodes < 1 or episodes > 20:
        raise ValueError("episodes must be between 1 and 20")
    safety_limit_rad_s = validate_safety_limit(safety_limit_rad_s)
    task = _policy_task(task_id)
    policy = load_policy(policy_ref, workspace_root)
    contract = policy["contract"]
    dof = contract["dof"]
    model, resolved_id = load_mujoco_model(robot_id, mjcf_path, mjcf_xml)
    if model.nq < dof or model.nu < dof:
        raise PolicyError("policy_contract_invalid", f"policy dof {dof} does not fit robot {resolved_id}")
    eef_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_SITE, "eef")
    if eef_id < 0:
        raise ValueError("robot model is missing the required eef site")
    data = mujoco.MjData(model)
    target_xy = np.asarray(task["target_xy"], dtype=np.float64)

    episode_results = []
    successes = 0
    overall_peak = 0.0
    for ep in range(episodes):
        ep_seed = seed + ep
        rng = np.random.default_rng(ep_seed)
        mujoco.mj_resetData(model, data)
        if task["start"] == "random":
            data.qpos[0] = float(rng.uniform(-0.4, 0.4))
            if dof > 1:
                data.qpos[1] = float(rng.uniform(-0.4, 0.4))
        mujoco.mj_forward(model, data)
        chunk = None
        cursor = 0
        ep_peak = 0.0
        for step in range(task["steps"]):
            if chunk is None or cursor >= len(chunk):
                eef_xyz = data.site_xpos[eef_id]
                observation = {
                    "qpos": [float(value) for value in data.qpos[:dof]],
                    "qvel": [float(value) for value in data.qvel[:dof]],
                    "eef_pos": [float(eef_xyz[0]), float(eef_xyz[1])],
                    "target_pos": [float(target_xy[0]), float(target_xy[1])],
                    "step": step,
                    "episode": ep,
                    "seed": ep_seed,
                }
                chunk = policy_act(policy, observation)["action_chunk"]
                cursor = 0
            position_target = np.asarray(chunk[cursor], dtype=np.float64)
            cursor += 1
            q = data.qpos[:dof]
            v = data.qvel[:dof]
            ctrl = np.clip(POLICY_SERVO_KP * (position_target - q) - POLICY_SERVO_KD * v, -5.0, 5.0)
            for index in range(dof):
                data.ctrl[index] = float(ctrl[index])
            for extra in range(dof, model.nu):
                data.ctrl[extra] = float(-2.0 * data.qpos[extra] - 0.5 * data.qvel[extra])
            mujoco.mj_step(model, data)
            validate_simulation_state(data)
            step_peak = float(np.max(np.abs(data.qvel[: model.nv])))
            if step_peak > ep_peak:
                ep_peak = step_peak
        eef_xy = data.site_xpos[eef_id][:2]
        distance = float(np.linalg.norm(eef_xy - target_xy))
        if ep_peak > safety_limit_rad_s:
            failure_mode = "JOINT_VELOCITY_EXCEEDED"
        elif distance >= task["tolerance_m"]:
            failure_mode = "TARGET_MISSED"
        else:
            failure_mode = "NONE"
        succeeded = failure_mode == "NONE"
        successes += int(succeeded)
        overall_peak = max(overall_peak, ep_peak)
        episode_results.append(
            {
                "episode": ep,
                "seed": ep_seed,
                "succeeded": succeeded,
                "failure_mode": failure_mode,
                "final_distance_m": round(distance, 4),
                "peak_joint_velocity_rad_s": round(ep_peak, 4),
                "steps": task["steps"],
            }
        )
    verdict = "PASS" if successes == episodes else "FAIL"
    failure_modes = [result["failure_mode"] for result in episode_results if result["failure_mode"] != "NONE"]
    return {
        "ok": True,
        "schema": POLICY_TASK_SCHEMA,
        "policy_id": policy["policy_id"],
        "policy_sha256": policy["policy_sha256"],
        "task_id": task_id,
        "robot_id": resolved_id,
        "episodes": episodes,
        "successes": successes,
        "success_rate": round(successes / episodes, 4),
        "verdict": verdict,
        "failure_mode": "NONE" if verdict == "PASS" else failure_modes[0],
        "peak_joint_velocity_rad_s": round(overall_peak, 4),
        "safety_limit_rad_s": safety_limit_rad_s,
        "episode_results": episode_results,
    }


def run_policy_conformance(workspace_root=None, episodes: int = 3, seed: int = 1000, safety_limit_rad_s: float = 4.0) -> dict:
    """Run the conformance pack and compare each row with the expected table."""
    rows = []
    for expected in POLICY_CONFORMANCE_TABLE:
        result = run_policy_task(
            expected["policy"],
            expected["task"],
            episodes=episodes,
            seed=seed,
            safety_limit_rad_s=safety_limit_rad_s,
            workspace_root=workspace_root,
        )
        rows.append(
            {
                "policy": expected["policy"],
                "task": expected["task"],
                "verdict": result["verdict"],
                "failure_mode": result["failure_mode"],
                "expected_verdict": expected["verdict"],
                "expected_failure_mode": expected["failure_mode"],
                "peak_joint_velocity_rad_s": result["peak_joint_velocity_rad_s"],
                "policy_sha256": result["policy_sha256"],
                "matches": result["verdict"] == expected["verdict"] and result["failure_mode"] == expected["failure_mode"],
            }
        )
    return {
        "ok": True,
        "schema": POLICY_CONFORMANCE_SCHEMA,
        "rows": rows,
        "matches_expected": all(row["matches"] for row in rows),
    }


def run_suite(
    robot_id: str = "dirgha_2dof_reacher",
    episodes: int = 5,
    steps_per_episode: int = 200,
    safety_limit_rad_s: float = 4.0,
    mjcf_path: str = "",
    mjcf_xml: str = "",
    replay_html_path: str = "",
    policy_ref: str = "",
):
    if episodes < 1 or episodes > 20 or steps_per_episode < 1 or steps_per_episode > 2000 or episodes * steps_per_episode > 40_000:
        raise ValueError("evaluation work exceeds the budget of 20 episodes, 2000 steps each, or 40000 total steps")
    safety_limit_rad_s = validate_safety_limit(safety_limit_rad_s)
    policy = load_policy(policy_ref) if policy_ref else None
    if policy is not None and policy["contract"]["dof"] != 2:
        raise PolicyError("policy_contract_invalid", f"policy {policy['policy_id']!r} must act on 2 joints for this suite")
    model, resolved_id = load_mujoco_model(robot_id, mjcf_path, mjcf_xml)
    data = mujoco.MjData(model)
    eef_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_SITE, "eef")
    if eef_id < 0:
        raise ValueError("robot model is missing the required eef site")
    if not replay_html_path:
        raise ValueError("replay output path is required")
    replay_html_path = os.path.abspath(replay_html_path)
    if os.path.realpath(os.path.dirname(replay_html_path)) != os.path.realpath("data/replays"):
        raise ValueError("replay output must be inside data/replays")
    if os.path.lexists(replay_html_path):
        raise FileExistsError(f"replay output already exists: {replay_html_path}")
    os.makedirs(os.path.dirname(replay_html_path), exist_ok=True)
    target_pos = np.array([0.45, 0.35, 0.0])

    q_goal_2d = solve_2link_ik(0.45, 0.35)
    kp = 6.0
    kd = 2.2

    episode_records = []
    failed_episodes = []
    action_trace_lines = []
    successes = 0
    max_vel_observed = 0.0

    for ep in range(episodes):
        seed = 1000 + ep
        rng = np.random.default_rng(seed)
        mujoco.mj_resetData(model, data)
        data.qpos[0] = float(rng.uniform(-0.4, 0.4))
        if model.nq > 1:
            data.qpos[1] = float(rng.uniform(-0.4, 0.4))
        mujoco.mj_forward(model, data)

        ep_frames = []
        ep_peak_vel = 0.0
        ep_vel_violation_step = None
        ep_violating_joint = None
        chunk = None
        cursor = 0

        for step in range(steps_per_episode):
            if policy is None:
                q_err = q_goal_2d - data.qpos[:2]
            else:
                if chunk is None or cursor >= len(chunk):
                    eef_xyz = data.site_xpos[eef_id]
                    observation = {
                        "qpos": [float(value) for value in data.qpos[:2]],
                        "qvel": [float(value) for value in data.qvel[:2]],
                        "eef_pos": [float(eef_xyz[0]), float(eef_xyz[1])],
                        "target_pos": [float(target_pos[0]), float(target_pos[1])],
                        "step": step,
                        "episode": ep,
                        "seed": seed,
                    }
                    chunk = policy_act(policy, observation)["action_chunk"]
                    cursor = 0
                q_err = np.asarray(chunk[cursor], dtype=np.float64) - data.qpos[:2]
                cursor += 1
            ctrl_2d = np.clip(kp * q_err - kd * data.qvel[:2], -5.0, 5.0)
            data.ctrl[0] = ctrl_2d[0]
            if model.nu > 1:
                data.ctrl[1] = ctrl_2d[1]
            for extra in range(2, model.nu):
                data.ctrl[extra] = float(-2.0 * data.qpos[extra] - 0.5 * data.qvel[extra])

            mujoco.mj_step(model, data)
            validate_simulation_state(data)

            abs_vels = np.abs(data.qvel[: model.nv])
            peak_step_vel = float(np.max(abs_vels))
            if peak_step_vel > max_vel_observed:
                max_vel_observed = peak_step_vel
            if peak_step_vel > ep_peak_vel:
                ep_peak_vel = peak_step_vel
            if peak_step_vel > safety_limit_rad_s and ep_vel_violation_step is None:
                ep_vel_violation_step = step
                worst_j = int(np.argmax(abs_vels))
                ep_violating_joint = (
                    mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, worst_j) or f"joint_{worst_j}"
                )

            if step % 10 == 0 or step == steps_per_episode - 1:
                eef_xyz = data.site_xpos[eef_id]
                action_trace_lines.append(
                    f"ep={ep}:s={step}:q=[{data.qpos[0]:.4f},{data.qpos[1]:.4f}]:u=[{ctrl_2d[0]:.4f},{ctrl_2d[1]:.4f}]"
                )
                ep_frames.append(
                    {
                        "step": step,
                        "q1": round(float(data.qpos[0]), 4),
                        "q2": round(float(data.qpos[1]) if model.nq > 1 else 0.0, 4),
                        "eef_x": round(float(eef_xyz[0]), 4),
                        "eef_y": round(float(eef_xyz[1]), 4),
                        "vel_mag": round(peak_step_vel, 4),
                    }
                )

        final_eef = data.site_xpos[eef_id]
        dist = float(np.linalg.norm(final_eef[:2] - target_pos[:2]))
        vel_ok = ep_peak_vel <= safety_limit_rad_s
        succeeded = (dist < 0.08) and vel_ok

        if succeeded:
            successes += 1
            failure_mode = "NONE"
        elif not vel_ok:
            failure_mode = "JOINT_VELOCITY_EXCEEDED"
            failed_episodes.append(
                {
                    "episode_index": ep,
                    "seed": seed,
                    "failure_mode": failure_mode,
                    "violating_joint": ep_violating_joint,
                    "step_of_failure": ep_vel_violation_step or 0,
                    "observed_value": round(ep_peak_vel, 4),
                    "limit_value": safety_limit_rad_s,
                    "final_distance_m": round(dist, 4),
                    "remediation_hint": f"Increase joint damping kd or clip control torque on {ep_violating_joint}.",
                }
            )
        else:
            failure_mode = "TARGET_MISSED"
            failed_episodes.append(
                {
                    "episode_index": ep,
                    "seed": seed,
                    "failure_mode": failure_mode,
                    "violating_joint": None,
                    "step_of_failure": steps_per_episode - 1,
                    "observed_value": round(dist, 4),
                    "limit_value": 0.08,
                    "final_distance_m": round(dist, 4),
                    "remediation_hint": "Increase proportional gain kp or horizon steps_per_episode.",
                }
            )

        episode_records.append(
            {
                "episode": ep,
                "seed": seed,
                "succeeded": succeeded,
                "failure_mode": failure_mode,
                "peak_velocity_rad_s": round(ep_peak_vel, 4),
                "final_distance_m": round(dist, 4),
                "frames": ep_frames,
            }
        )

    trace_material = "\n".join(action_trace_lines)
    if policy is not None:
        trace_material = f"{policy_repro_material(policy)}\n{trace_material}"
    ci_low, ci_high = wilson_ci_95(successes, episodes)

    write_interactive_canvas_replay_html(
        replay_html_path,
        resolved_id,
        episodes,
        successes,
        ci_low,
        ci_high,
        max_vel_observed,
        safety_limit_rad_s,
        episode_records,
    )

    result = {
        "ok": True,
        "mujoco_version": mujoco.__version__,
        "robot_id": resolved_id,
        "episodes": episodes,
        "successes": successes,
        "success_rate": round(successes / max(1, episodes), 4),
        "wilson_ci_95": [ci_low, ci_high],
        "peak_joint_velocity_rad_s": round(max_vel_observed, 4),
        "safety_limit_rad_s": safety_limit_rad_s,
        "failed_episodes": failed_episodes,
        "trace_material": trace_material,
        "replay_html_path": replay_html_path,
    }
    if policy is not None:
        result["policy"] = {
            "id": policy["policy_id"],
            "policy_sha256": policy["policy_sha256"],
            "contract_sha256": policy["contract_sha256"],
            "module": policy["module_path"],
        }
    print(json.dumps(result))



# --- Site Acceptance Testing (SAT) perturbation matrix ----------------------
#
# Every scenario declares the perturbations it needs and the procedure it runs.
# `apply_sat_perturbations` is the only place a perturbation is applied, and it
# returns a record of what it actually changed, measured back off the model and
# the control loop rather than copied out of the declaration. `sat_label_problems`
# then requires the declared label, the declared values, the numbers the
# description claims, and the applied record to agree. `run_acceptance_matrix`
# refuses to emit a dossier when they do not.

SAT_EXPECTED_SCENARIOS = 20
SAT_SCENARIO_STEPS = 600
SAT_POSITION_TOLERANCE_M = 0.085
SAT_NOMINAL_PAYLOAD_KG = 0.5
SAT_TASK_KP = 65.0
SAT_TASK_KD = 1.8
SAT_SEED_VARIATION_LABEL = "NOMINAL_SEED_VARIATION"
SAT_GATING_SEVERITIES = ("CRITICAL", "NON_CRITICAL")
SAT_SIGNAL_SEVERITY = "SIGNAL"

# Workspace-plane task points (metres). Both bundled arms have a 0.75 m reach.
SAT_TASK_POINTS = {
    "home": (0.28, 0.02),
    "pick": (0.40, 0.28),
    "place": (0.46, 0.34),
    "dock_approach": (0.52, 0.26),
    "dock": (0.55, 0.30),
    "max_reach": (0.66, 0.12),
}

# Label -> the perturbation kinds the label promises. An empty tuple promises
# that no perturbation is applied at all.
SAT_LABEL_REQUIREMENTS = {
    "NOMINAL_PRECISION": (),
    "PAYLOAD_MASS_PLUS_30PCT": ("payload_mass_scale",),
    "SENSOR_NOISE_PERTURBATION": ("encoder_noise_sigma_rad",),
    "ACTUATOR_DROOP": ("torque_limit_fraction",),
    SAT_SEED_VARIATION_LABEL: ("start_pose_seed",),
}
SAT_PERTURBATION_KINDS = (
    "payload_mass_scale",
    "payload_com_offset_m",
    "encoder_noise_sigma_rad",
    "torque_limit_fraction",
    "start_pose_seed",
)


def sat_scenario_specs():
    """The declared matrix: label, severity, procedure and perturbations per scenario."""

    def spec(scenario_id, label, severity, description, waypoints, perturbations=None, steps=SAT_SCENARIO_STEPS, hold_steps=0):
        index = int(scenario_id.split("-")[1])
        return {
            "scenario_id": scenario_id,
            "label": label,
            "severity": severity,
            "description": description,
            "waypoints": tuple(waypoints),
            "steps_per_waypoint": steps,
            "hold_steps": hold_steps,
            "perturbations": dict(perturbations or {}),
            "seed": 2000 + index - 1,
        }

    payload = {"payload_mass_scale": 1.30}
    return [
        spec("SAT-01", "NOMINAL_PRECISION", "CRITICAL", "Nominal home-to-pick reach (home -> pick), no perturbation", ("pick",)),
        spec("SAT-02", "NOMINAL_PRECISION", "CRITICAL", "Nominal pick-to-place transfer (home -> pick -> place), no perturbation", ("pick", "place")),
        spec("SAT-03", "NOMINAL_PRECISION", "CRITICAL", "Nominal docking alignment (home -> dock_approach -> dock), no perturbation", ("dock_approach", "dock")),
        spec("SAT-04", "NOMINAL_PRECISION", "CRITICAL", "Nominal return-to-home cycle (home -> place -> home), no perturbation", ("place", "home")),
        spec("SAT-05", "PAYLOAD_MASS_PLUS_30PCT", "CRITICAL", "+30% payload mass at max reach (max_reach)", ("max_reach",), payload),
        spec("SAT-06", "PAYLOAD_MASS_PLUS_30PCT", "CRITICAL", "+30% payload mass, shorter return horizon (place -> home, 550 steps per leg)", ("place", "home"), payload, steps=550),
        spec("SAT-07", "PAYLOAD_MASS_PLUS_30PCT", "CRITICAL", "+30% payload mass with a 30 mm eccentric payload CoM offset", ("place",), {**payload, "payload_com_offset_m": 0.030}),
        spec("SAT-08", "PAYLOAD_MASS_PLUS_30PCT", "CRITICAL", "+30% payload mass, sustained 120-step hold at place", ("place",), payload, hold_steps=120),
        spec("SAT-09", "SENSOR_NOISE_PERTURBATION", "NON_CRITICAL", "Encoder Gaussian noise sigma=0.015 rad", ("pick",), {"encoder_noise_sigma_rad": 0.015}),
        spec("SAT-10", "SENSOR_NOISE_PERTURBATION", "NON_CRITICAL", "Encoder Gaussian noise sigma=0.020 rad", ("pick",), {"encoder_noise_sigma_rad": 0.020}),
        spec("SAT-11", "SENSOR_NOISE_PERTURBATION", "NON_CRITICAL", "Encoder Gaussian noise sigma=0.025 rad", ("pick",), {"encoder_noise_sigma_rad": 0.025}),
        spec("SAT-12", "SENSOR_NOISE_PERTURBATION", "NON_CRITICAL", "Encoder Gaussian noise sigma=0.030 rad", ("pick",), {"encoder_noise_sigma_rad": 0.030}),
        spec("SAT-13", SAT_SEED_VARIATION_LABEL, SAT_SIGNAL_SEVERITY, "Nominal seed 2012 start pose", ("pick",), {"start_pose_seed": 2012}),
        spec("SAT-14", SAT_SEED_VARIATION_LABEL, SAT_SIGNAL_SEVERITY, "Nominal seed 2013 start pose", ("pick",), {"start_pose_seed": 2013}),
        spec("SAT-15", SAT_SEED_VARIATION_LABEL, SAT_SIGNAL_SEVERITY, "Nominal seed 2014 start pose", ("pick",), {"start_pose_seed": 2014}),
        spec("SAT-16", SAT_SEED_VARIATION_LABEL, SAT_SIGNAL_SEVERITY, "Nominal seed 2015 start pose", ("pick",), {"start_pose_seed": 2015}),
        spec("SAT-17", "ACTUATOR_DROOP", "CRITICAL", "-15% max torque at place", ("place",), {"torque_limit_fraction": 0.85}),
        spec("SAT-18", "ACTUATOR_DROOP", "CRITICAL", "-15% max torque with +15% payload mass", ("place",), {"torque_limit_fraction": 0.85, "payload_mass_scale": 1.15}),
        spec("SAT-19", SAT_SEED_VARIATION_LABEL, SAT_SIGNAL_SEVERITY, "Nominal seed 2018 start pose", ("pick",), {"start_pose_seed": 2018}),
        spec("SAT-20", SAT_SEED_VARIATION_LABEL, SAT_SIGNAL_SEVERITY, "Nominal seed 2019 start pose", ("pick",), {"start_pose_seed": 2019}),
    ]


def sat_close(left, right, tolerance=1e-6):
    return abs(float(left) - float(right)) <= tolerance


def sat_applied_summary(applied):
    """Human- and machine-readable record of what a scenario actually applied."""
    if not applied:
        return ["none"]
    return [f"{kind}={float(value):g}" for kind, value in sorted(applied.items())]


def sat_description_claims(description):
    """Numeric perturbation claims written into a scenario description."""
    claims = {}
    for value in re.findall(r"\+([0-9]+)% payload", description):
        claims["payload_mass_scale"] = 1.0 + int(value) / 100.0
    for value in re.findall(r"-([0-9]+)% max torque", description):
        claims["torque_limit_fraction"] = 1.0 - int(value) / 100.0
    for value in re.findall(r"sigma=([0-9.]+) rad", description):
        claims["encoder_noise_sigma_rad"] = float(value)
    for value in re.findall(r"seed ([0-9]{4})", description):
        claims["start_pose_seed"] = float(value)
    for value in re.findall(r"([0-9]+) mm eccentric payload CoM offset", description):
        claims["payload_com_offset_m"] = int(value) / 1000.0
    return claims


def sat_label_problems(scenarios):
    """Problems where a scenario's label, description and applied perturbation disagree."""
    problems = []
    for scenario in scenarios:
        sid = scenario["scenario_id"]
        label = scenario["label"]
        description = scenario["description"]
        declared = dict(scenario.get("perturbations") or {})
        applied = dict(scenario.get("applied") or {})
        if scenario["severity"] not in SAT_GATING_SEVERITIES + (SAT_SIGNAL_SEVERITY,):
            problems.append(f"{sid}: unknown severity {scenario['severity']!r}")
        required = SAT_LABEL_REQUIREMENTS.get(label)
        if required is None:
            problems.append(f"{sid}: label {label!r} has no declared perturbation requirement")
            continue
        if not required and applied:
            problems.append(f"{sid}: label {label!r} promises no perturbation but applied {sorted(applied)}")
        for kind in required:
            if kind not in applied:
                problems.append(f"{sid}: label {label!r} requires {kind} but applied {sorted(applied) or ['none']}")
        for kind in sorted(set(declared) | set(applied)):
            if kind not in SAT_PERTURBATION_KINDS:
                problems.append(f"{sid}: unknown perturbation kind {kind!r}")
            elif kind in declared and kind in applied and not sat_close(declared[kind], applied[kind]):
                problems.append(f"{sid}: declared {kind}={declared[kind]:g} but applied {kind}={applied[kind]:g}")
        if "start_pose_seed" in declared and not sat_close(declared["start_pose_seed"], scenario["seed"]):
            problems.append(
                f"{sid}: declared seed {declared['start_pose_seed']:g} is not the scenario seed {scenario['seed']}"
            )
        if set(declared) != set(applied):
            problems.append(f"{sid}: applied {sorted(applied) or ['none']} does not match declared {sorted(declared) or ['none']}")
        for kind, claim in sat_description_claims(description).items():
            if kind not in applied:
                problems.append(f"{sid}: description claims {kind}={claim:g} but nothing was applied")
            elif not sat_close(claim, applied[kind]):
                problems.append(f"{sid}: description claims {kind}={claim:g} but applied {applied[kind]:g}")
        if "no perturbation" in description and applied:
            problems.append(f"{sid}: description promises no perturbation but applied {sorted(applied)}")
    return problems


def sat_matrix_problems(scenarios):
    """Whole-matrix problems: count, duplicate ids, and every per-scenario label problem."""
    problems = []
    ids = [scenario["scenario_id"] for scenario in scenarios]
    duplicates = sorted({sid for sid in ids if ids.count(sid) > 1})
    if duplicates:
        problems.append(f"duplicate scenario ids: {duplicates}")
    if len(scenarios) != SAT_EXPECTED_SCENARIOS:
        problems.append(f"matrix declares {len(scenarios)} scenarios, expected {SAT_EXPECTED_SCENARIOS}")
    return problems + sat_label_problems(scenarios)


def sat_gate(scenarios):
    """Gate over gating severities only; seed variation is reported as its own signal."""
    gating = [s for s in scenarios if s["severity"] in SAT_GATING_SEVERITIES]
    signal = [s for s in scenarios if s["severity"] == SAT_SIGNAL_SEVERITY]
    critical_failures = sum(1 for s in gating if s["severity"] == "CRITICAL" and not s["passed"])
    gating_passed = sum(1 for s in gating if s["passed"])
    signal_passed = sum(1 for s in signal if s["passed"])
    if critical_failures > 0:
        verdict = "BLOCKED_CRITICAL_FAILURE"
    elif len(scenarios) != SAT_EXPECTED_SCENARIOS or gating_passed != len(gating):
        verdict = "BLOCKED_INCOMPLETE_OR_FAILED_MATRIX"
    else:
        verdict = "PASS_GO_LIVE_APPROVED"
    return {
        "gate_verdict": verdict,
        "critical_failures": critical_failures,
        "gating_scenarios": len(gating),
        "gating_passed": gating_passed,
        "signal_scenarios": len(signal),
        "signal_failures": len(signal) - signal_passed,
        "seed_variation": {
            "scenarios": len(signal),
            "passed": signal_passed,
            "verdict": "STABLE_ACROSS_SEEDS" if signal_passed == len(signal) else "SEED_SENSITIVE",
        },
    }


def sat_rated_torque_nm(model):
    """Torque ceiling the model's actuators can actually accept."""
    ceilings = []
    for index in range(model.nu):
        low, high = (abs(float(bound)) for bound in model.actuator_ctrlrange[index])
        ceilings.append(min(low, high))
    if not ceilings:
        raise ValueError("acceptance model has no actuators")
    return min(ceilings)


def sat_model_xml(robot_id, mjcf_path="", mjcf_xml=""):
    if mjcf_xml.strip():
        return mjcf_xml
    if mjcf_path.strip() and os.path.exists(mjcf_path):
        with open(mjcf_path, encoding="utf-8") as handle:
            return handle.read()
    if robot_id not in BUILTIN_MODELS:
        raise ValueError(f"unknown robot_id: {robot_id}")
    return BUILTIN_MODELS[robot_id]


def apply_sat_perturbations(xml, scenario):
    """Compile the scenario's model with its declared perturbations; return (model, data, eef_id, applied, config)."""
    declared = dict(scenario.get("perturbations") or {})
    unknown = sorted(set(declared) - set(SAT_PERTURBATION_KINDS))
    if unknown:
        raise ValueError(f"scenario {scenario['scenario_id']} declares unknown perturbations: {unknown}")

    spec = mujoco.MjSpec.from_string(xml)
    eef_site = spec.site("eef")
    if eef_site is None:
        raise ValueError("robot model is missing the required eef site")
    payload_scale = float(declared.get("payload_mass_scale", 1.0))
    com_offset = float(declared.get("payload_com_offset_m", 0.0))
    payload_kg = SAT_NOMINAL_PAYLOAD_KG * payload_scale
    payload_pos = [float(value) for value in eef_site.pos]
    payload_pos[0] += com_offset
    payload_geom = spec.body(eef_site.parent.name).add_geom()
    payload_geom.name = "sat_payload"
    payload_geom.type = mujoco.mjtGeom.mjGEOM_SPHERE
    payload_geom.size = [0.02, 0.0, 0.0]
    payload_geom.mass = payload_kg
    payload_geom.pos = payload_pos

    model = spec.compile()
    eef_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_SITE, "eef")
    if eef_id < 0:
        raise ValueError("robot model is missing the required eef site")
    data = mujoco.MjData(model)
    mujoco.mj_resetData(model, data)

    rated_torque = sat_rated_torque_nm(model)
    torque_clip = rated_torque * float(declared.get("torque_limit_fraction", 1.0))
    noise_sigma = float(declared.get("encoder_noise_sigma_rad", 0.0))
    if noise_sigma and model.nq != model.nv:
        raise ValueError("encoder-noise scenarios require one degree of freedom per joint")

    data.qpos[:] = model.qpos0
    data.qvel[:] = 0.0
    if "start_pose_seed" in declared:
        if not sat_close(declared["start_pose_seed"], scenario["seed"]):
            raise ValueError(
                f"scenario {scenario['scenario_id']} seed {scenario['seed']} does not match its declared start pose seed"
            )
        pose_rng = np.random.default_rng(scenario["seed"])
        data.qpos[0] = float(pose_rng.uniform(-0.35, 0.35))
        if model.nq > 1:
            data.qpos[1] = float(pose_rng.uniform(-0.35, 0.35))
    mujoco.mj_forward(model, data)

    # Record what the compiled model and the loop actually hold after the mutation above.
    applied = {}
    payload_geom_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, "sat_payload")
    if payload_geom_id < 0:
        raise ValueError("payload geom was not compiled into the model")
    payload_body_id = int(model.geom_bodyid[payload_geom_id])
    stock_model = mujoco.MjModel.from_xml_string(xml)
    measured_payload_kg = float(model.body_mass[payload_body_id]) - float(stock_model.body_mass[payload_body_id])
    if payload_scale != 1.0:
        applied["payload_mass_scale"] = round(measured_payload_kg / SAT_NOMINAL_PAYLOAD_KG, 6)
    measured_offset = float(model.geom_pos[payload_geom_id][0]) - float(eef_site.pos[0])
    if com_offset:
        applied["payload_com_offset_m"] = round(measured_offset, 6)
    if torque_clip != rated_torque:
        applied["torque_limit_fraction"] = round(torque_clip / rated_torque, 6)
    if noise_sigma:
        applied["encoder_noise_sigma_rad"] = noise_sigma
    if "start_pose_seed" in declared:
        if np.allclose(data.qpos, model.qpos0):
            raise ValueError(f"scenario {scenario['scenario_id']} start pose seed did not move the arm off qpos0")
        applied["start_pose_seed"] = float(scenario["seed"])

    return model, data, eef_id, applied, {
        "torque_clip": torque_clip,
        "encoder_noise_sigma_rad": noise_sigma,
        "noise_rng": np.random.default_rng(scenario["seed"] + 1),
    }


def sat_track_target(model, data, eef_id, target, steps, torque_clip, noise_sigma, noise_rng):
    """Drive the tool towards one task point; returns (peak joint speed, clipped control steps)."""
    peak = 0.0
    clipped_steps = 0
    jacp = np.zeros((3, model.nv))
    for _ in range(steps):
        mujoco.mj_jacSite(model, data, jacp, None, eef_id)
        error = target - data.site_xpos[eef_id]
        if noise_sigma > 0:
            error = error + jacp @ noise_rng.normal(0.0, noise_sigma, size=model.nv)
        tau = jacp.T @ (SAT_TASK_KP * error) - SAT_TASK_KD * data.qvel[: model.nv]
        clipped = False
        for joint in range(min(model.nu, model.nv)):
            command = float(np.clip(tau[joint], -torque_clip, torque_clip))
            if abs(command - tau[joint]) > 1e-12:
                clipped = True
            data.ctrl[joint] = command
        clipped_steps += int(clipped)
        mujoco.mj_step(model, data)
        validate_simulation_state(data)
        peak = max(peak, float(np.max(np.abs(data.qvel[: model.nv]))))
    return peak, clipped_steps


def run_acceptance_matrix(
    robot_id: str = "so101_6dof_arm",
    site_name: str = "Addverb_Noida_Cell_04",
    safety_limit_rad_s: float = 4.0,
):
    """
    20-Scenario Site Acceptance Testing (SAT) Perturbation Matrix.
    Categories:
      1. SAT-01–SAT-04: Nominal pick-and-place / docking / return procedures (CRITICAL)
      2. SAT-05–SAT-08: Payload mass +30% over the nominal 0.5 kg tool payload (CRITICAL)
      3. SAT-09–SAT-12: Encoder Gaussian noise, sigma 0.015–0.030 rad (NON_CRITICAL)
      4. SAT-13–SAT-16, SAT-19–SAT-20: Start-pose seed variation (SIGNAL — reported, never gating)
      5. SAT-17–SAT-18: Actuator torque ceiling at 85% of rated (CRITICAL)
    """
    safety_limit_rad_s = validate_safety_limit(safety_limit_rad_s)
    specs = sat_scenario_specs()
    declaration_problems = sat_matrix_problems([dict(spec, applied=dict(spec["perturbations"])) for spec in specs])
    if declaration_problems:
        raise ValueError("acceptance matrix labels disagree with their declarations: " + "; ".join(declaration_problems))

    scenario_results = []
    punch_list = []
    consistency_problems = []
    resolved_id = robot_id

    xml = sat_model_xml(robot_id)
    for scenario in specs:
        model, data, eef_id, applied, config = apply_sat_perturbations(xml, scenario)

        peak_vel = 0.0
        clipped_steps = 0
        for name in scenario["waypoints"]:
            target = np.array([*SAT_TASK_POINTS[name], 0.0])
            leg_peak, leg_clipped = sat_track_target(
                model,
                data,
                eef_id,
                target,
                scenario["steps_per_waypoint"],
                config["torque_clip"],
                config["encoder_noise_sigma_rad"],
                config["noise_rng"],
            )
            peak_vel = max(peak_vel, leg_peak)
            clipped_steps += leg_clipped
        final_target = np.array([*SAT_TASK_POINTS[scenario["waypoints"][-1]], 0.0])
        if scenario["hold_steps"]:
            hold_peak, hold_clipped = sat_track_target(
                model,
                data,
                eef_id,
                final_target,
                scenario["hold_steps"],
                config["torque_clip"],
                config["encoder_noise_sigma_rad"],
                config["noise_rng"],
            )
            peak_vel = max(peak_vel, hold_peak)
            clipped_steps += hold_clipped

        dist = float(np.linalg.norm(data.site_xpos[eef_id][:2] - final_target[:2]))
        vel_ok = peak_vel <= safety_limit_rad_s
        passed = (dist < SAT_POSITION_TOLERANCE_M) and vel_ok

        scenario_results.append(
            {
                "scenario_id": scenario["scenario_id"],
                "category": scenario["label"],
                "severity": scenario["severity"],
                "description": scenario["description"],
                "mass_scale": applied.get("payload_mass_scale", 1.0),
                "sensor_noise_std": applied.get("encoder_noise_sigma_rad", 0.0),
                "torque_limit_nm": round(config["torque_clip"], 6),
                "seed": scenario["seed"],
                "applied_perturbations": sat_applied_summary(applied),
                "torque_clipped_steps": clipped_steps,
                "passed": passed,
                "peak_velocity_rad_s": round(peak_vel, 4),
                "final_error_m": round(dist, 4),
            }
        )
        consistency_problems.extend(sat_label_problems([dict(scenario, applied=applied)]))
        if not passed:
            punch_list.append(
                {
                    "scenario_id": scenario["scenario_id"],
                    "severity": scenario["severity"],
                    "owner": "Commissioning Lead",
                    "issue": f"{scenario['description']}: final error {dist:.4f} m, peak vel {peak_vel:.3f} rad/s",
                    "remediation": "Increase derivative damping kd or allow a longer approach horizon.",
                }
            )

    if consistency_problems:
        raise ValueError("acceptance labels disagree with the applied perturbations: " + "; ".join(consistency_problems))

    counts = sat_gate(scenario_results)
    passed_count = sum(1 for result in scenario_results if result["passed"])
    ci_low, ci_high = wilson_ci_95(passed_count, len(scenario_results))
    out = {
        "ok": True,
        "execution_succeeded": True,
        "mujoco_version": mujoco.__version__,
        "site_name": site_name,
        "robot_id": resolved_id,
        "safety_limit_rad_s": safety_limit_rad_s,
        "total_scenarios": len(scenario_results),
        "passed_scenarios": passed_count,
        "coverage_pct": round(100.0 * len(scenario_results) / len(specs), 4),
        "wilson_ci_95": [ci_low, ci_high],
        "scenarios": scenario_results,
        "punch_list": punch_list,
        **counts,
    }
    print(json.dumps(out))

def _policy_failure(error: PolicyError):
    print(json.dumps({"ok": False, "reason": error.reason, "detail": error.detail}))
    sys.exit(2)


def main():
    parser = argparse.ArgumentParser(description="Dirgha Full Native MuJoCo 3.17.0 Engine")
    parser.add_argument(
        "--mode",
        default="eval",
        choices=["eval", "inspect", "step", "reset", "acceptance", "policy-load", "policy-contract", "policy-infer", "policy-task", "policy-conformance"],
    )
    parser.add_argument("--robot", default="dirgha_2dof_reacher")
    parser.add_argument("--site", default="Addverb_Noida_Cell_04")
    parser.add_argument("--mjcf-path", default="")
    parser.add_argument("--mjcf-xml", default="")
    parser.add_argument("--episodes", type=int, default=5)
    parser.add_argument("--steps", type=int, default=200)
    parser.add_argument("--safety-limit", type=float, default=4.0)
    parser.add_argument("--session-id", default="sim_01")
    parser.add_argument("--seed", type=int, default=1000)
    parser.add_argument("--action", default="")
    parser.add_argument("--state-file", default="")
    parser.add_argument("--replay-html-path", default="")
    parser.add_argument("--model-id", default="")
    parser.add_argument("--policy", default="")
    parser.add_argument("--policy-module", default="")
    parser.add_argument("--observation", default="{}")
    parser.add_argument("--task", default="reach_v1")
    args = parser.parse_args()
    if args.episodes < 1 or args.episodes > 20 or args.steps < 1 or args.steps > 2000 or args.episodes * args.steps > 40_000:
        parser.error("episodes and steps exceed the evaluation work budget")
    try:
        args.safety_limit = validate_safety_limit(args.safety_limit)
    except ValueError as error:
        parser.error(str(error))

    if args.mode == "policy-load":
        try:
            policy = load_policy(args.policy)
        except PolicyError as error:
            _policy_failure(error)
        print(json.dumps(describe_policy(policy)))
    elif args.mode == "policy-contract":
        try:
            print(json.dumps(load_policy_contract(args.policy)))
        except PolicyError as error:
            _policy_failure(error)
    elif args.mode == "policy-infer":
        try:
            observation = json.loads(args.observation)
            policy = load_policy(args.policy)
            action = policy_act(policy, observation)
        except PolicyError as error:
            _policy_failure(error)
        except ValueError as error:
            parser.error(f"--observation must be a JSON object: {error}")
        print(
            json.dumps(
                {
                    "ok": True,
                    "policy_session_id": policy["policy_session_id"],
                    "policy_id": policy["policy_id"],
                    "policy_sha256": policy["policy_sha256"],
                    **action,
                }
            )
        )
    elif args.mode == "policy-task":
        try:
            print(
                json.dumps(
                    run_policy_task(
                        args.policy,
                        task_id=args.task,
                        robot_id=args.robot,
                        episodes=args.episodes,
                        seed=args.seed,
                        safety_limit_rad_s=args.safety_limit,
                        mjcf_path=args.mjcf_path,
                        mjcf_xml=args.mjcf_xml,
                    )
                )
            )
        except PolicyError as error:
            _policy_failure(error)
    elif args.mode == "policy-conformance":
        try:
            print(json.dumps(run_policy_conformance(episodes=min(args.episodes, 20), seed=args.seed, safety_limit_rad_s=args.safety_limit)))
        except PolicyError as error:
            _policy_failure(error)
    elif args.mode == "inspect":
        print(json.dumps(inspect_model(args.robot, args.mjcf_path, args.mjcf_xml)))
    elif args.mode == "acceptance":
        run_acceptance_matrix(
            robot_id=args.robot, site_name=args.site, safety_limit_rad_s=args.safety_limit
        )
    elif args.mode in ("step", "reset"):
        if not args.state_file:
            parser.error("--state-file is required for step and reset")
        act_vals = []
        if args.mode == "step":
            try:
                act_vals = json.loads(args.action)
            except (TypeError, ValueError):
                parser.error("--action must be a JSON array")
            if not isinstance(act_vals, list):
                parser.error("--action must be a JSON array")
        print(
            json.dumps(
                step_stateful_session(
                    args.session_id,
                    args.robot,
                    act_vals,
                    reset=(args.mode == "reset"),
                    seed=args.seed,
                    state_file=args.state_file,
                    safety_limit_rad_s=args.safety_limit,
                    mjcf_path=args.mjcf_path,
                    model_id=args.model_id,
                )
            )
        )
    else:
        if not args.replay_html_path:
            parser.error("--replay-html-path is required for eval")
        if args.policy_module:
            try:
                run_suite(
                    robot_id=args.robot,
                    episodes=args.episodes,
                    steps_per_episode=args.steps,
                    safety_limit_rad_s=args.safety_limit,
                    mjcf_path=args.mjcf_path,
                    mjcf_xml=args.mjcf_xml,
                    replay_html_path=args.replay_html_path,
                    policy_ref=args.policy_module,
                )
            except PolicyError as error:
                _policy_failure(error)
        else:
            run_suite(
                robot_id=args.robot,
                episodes=args.episodes,
                steps_per_episode=args.steps,
                safety_limit_rad_s=args.safety_limit,
                mjcf_path=args.mjcf_path,
                mjcf_xml=args.mjcf_xml,
                replay_html_path=args.replay_html_path,
            )


if __name__ == "__main__":
    main()
