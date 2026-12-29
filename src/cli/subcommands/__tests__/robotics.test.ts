import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runRobotics } from "../robotics.js";
/** Contract tests for `dirgha robotics ros2-check` and `policy-check`. */
const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const JOINTS = [...["J1", "J2", "J3", "J4", "J5", "J6", "J7"], ...Array.from({ length: 20 }, (_, index) => `hand_${index}`)];
function capture(): { out: () => string; err: () => string; restore: () => void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write);
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write);
  return { out: () => out.join(""), err: () => err.join(""), restore: () => { outSpy.mockRestore(); errSpy.mockRestore(); } };
}
function urdf(limit: string): string {
  const links = ['<link name="base_link"/>', ...JOINTS.map((_, i) => `<link name="link_${i}"/>`)].join("");
  const joints = JOINTS.map((name, i) => `<joint name="${name}" type="revolute"><parent link="${i === 0 ? "base_link" : `link_${i - 1}`}"/><child link="link_${i}"/><limit ${limit}/></joint>`).join("");
  return `<robot name="dex_arm_01_test">${links}${joints}</robot>`;
}
const SRDF = '<robot name="dex_arm_01_test"><group name="arm"><chain base_link="base_link" tip_link="link_6"/></group><group name="hand"><chain base_link="link_6" tip_link="link_26"/></group><group_state name="home" group="arm"><joint name="J1" value="0"/></group_state></robot>';
async function scratchPackage(overrides: Record<string, string | null> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dirgha-robotics-"));
  dirs.push(root);
  const controllers = `controller_manager:\n  ros__parameters:\n    update_rate: 500\narm_controller:\n  ros__parameters:\n    joints:\n${JOINTS.slice(0, 7).map((j) => `      - ${j}`).join("\n")}\nhand_controller:\n  ros__parameters:\n    joints:\n${JOINTS.slice(7).map((j) => `      - ${j}`).join("\n")}\n`;
  const limits = `joint_limits:\n${JOINTS.map((j) => `  ${j}: { has_velocity_limits: true, max_velocity: 6.3, has_effort_limits: true, max_effort: 42.0 }`).join("\n")}\n`;
  const files: Record<string, string | null> = {
    "package.xml": '<package format="3"><name>dex_arm_01_description</name><version>1.0.0</version><maintainer email="robotics@dirgha.example">Dirgha Robotics</maintainer><license>Apache-2.0</license><buildtool_depend>ament_cmake</buildtool_depend></package>',
    "CMakeLists.txt": "cmake_minimum_required(VERSION 3.8)\nproject(dex_arm_01_description)\nfind_package(ament_cmake REQUIRED)\nament_package()\n",
    "urdf/dex_arm_01.urdf": urdf('lower="-1.5" upper="1.5" effort="42" velocity="6.3"'),
    "urdf/dex_arm_01.srdf": SRDF,
    "config/controllers.yaml": controllers,
    "config/joint_limits.yaml": limits,
    ...overrides,
  };
  for (const [rel, body] of Object.entries(files)) {
    if (body === null) continue;
    const path = join(root, rel);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, body);
  }
  return root;
}
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
describe("dirgha robotics ros2-check", () => {
  it("passes a clean 27-joint ROS 2 / MoveIt 2 export", async () => {
    const dir = await scratchPackage();
    const cap = capture();
    const code = runRobotics(["ros2-check", "--package", dir, "--expect-dof", "27", "--json"], { cwd: repoRoot });
    cap.restore();
    expect(code, cap.err()).toBe(0);
    const report = JSON.parse(cap.out());
    expect(report.ok).toBe(true);
    expect(report.dof).toBe(27);
    expect(report.package_name).toBe("dex_arm_01_description");
    expect(report.controllers.map((c: { name: string }) => c.name)).toEqual(["arm_controller", "hand_controller"]);
    expect(report.joint_limits).toBe(27);
    expect(report.findings).toEqual([]);
  });
  it("fails missing limits, a duplicate link, unknown controller joints, a missing SRDF and a DOF mismatch", async () => {
    const dir = await scratchPackage({
      "urdf/dex_arm_01.urdf": urdf('lower="-1.5" upper="1.5" velocity="6.3"').replace('<link name="link_0"/>', '<link name="link_0"/><link name="link_0"/>'),
      "config/controllers.yaml": "arm_controller:\n  ros__parameters:\n    joints: [J1, ghost_joint]\n",
      "urdf/dex_arm_01.srdf": null,
    });
    const cap = capture();
    const code = runRobotics(["ros2-check", "--package", dir, "--expect-dof", "7", "--json"], { cwd: repoRoot });
    cap.restore();
    expect(code).toBe(1);
    const codes = JSON.parse(cap.out()).findings.map((item: { code: string }) => item.code);
    expect(codes).toEqual(expect.arrayContaining(["urdf.joint_limit_missing", "urdf.duplicate_link", "controllers.unknown_joint", "srdf.missing", "urdf.dof_mismatch"]));
  });
  it("exits 2 for usage errors and a missing package directory", async () => {
    const cap = capture();
    expect(runRobotics(["ros2-check"], { cwd: repoRoot })).toBe(2);
    expect(runRobotics(["ros2-check", "--package", join(repoRoot, "no-such-package")], { cwd: repoRoot })).toBe(2);
    expect(runRobotics(["ros2-check", "--bogus"], { cwd: repoRoot })).toBe(2);
    expect(runRobotics(["nope"], { cwd: repoRoot })).toBe(2);
    cap.restore();
    expect(cap.err()).toContain("--package <dir> is required");
    expect(cap.err()).toContain('unknown command "nope"');
  });
});
describe("dirgha robotics policy-check", () => {
  it("accepts the bundled dex_arm_01_act 27-DoF 100-step contract", () => {
    const cap = capture();
    const code = runRobotics(["policy-check", "--policy", "dex_arm_01_act", "--expect-dof", "27", "--expect-horizon", "100", "--json"], { cwd: repoRoot });
    cap.restore();
    expect(code, cap.err()).toBe(0);
    const report = JSON.parse(cap.out());
    expect(report.ok).toBe(true);
    expect(report.policy_id).toBe("dex_arm_01_act");
    expect(report.dof).toBe(27);
    expect(report.chunk_horizon).toBe(100);
    expect(report.max_chunk_horizon).toBe(128);
    expect(report.backend).toBe("lerobot");
    expect(report.observation_keys).toEqual(["observation.state", "observation.environment_state"]);
    expect(report.action.shape).toEqual([27]);
    expect(report.checkpoint).toBe("checkpoints/act");
    expect(report.checkpoint_present).toBe(false);
    expect(report.policy_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.contract_sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it("refuses a 129-step horizon, an unknown field and a DOF mismatch", async () => {
    const root = await mkdtemp(join(tmpdir(), "dirgha-policy-"));
    dirs.push(root);
    const contract = JSON.parse(await readFile(join(repoRoot, "data", "robots", "policies", "dex_arm_01_act", "policy.json"), "utf8")) as Record<string, unknown>;
    const write = async (id: string, patch: Record<string, unknown>): Promise<void> => {
      const dir = join(root, "data", "robots", "policies", id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "policy.py"), '"""test policy"""\n');
      await writeFile(join(dir, "policy.json"), JSON.stringify({ ...contract, id, ...patch }));
    };
    await write("bad_horizon", { chunk_horizon: 129 });
    await write("bad_field", { surprise: true });
    await write("bad_action", { action: { kind: "joint_position", shape: [27], min: 5, max: 1 } });
    for (const id of ["bad_horizon", "bad_field", "bad_action"]) {
      const cap = capture();
      expect(runRobotics(["policy-check", "--policy", id, "--json"], { cwd: root })).toBe(1);
      cap.restore();
      expect(JSON.parse(cap.out()).findings.map((item: { code: string }) => item.code)).toContain("policy_contract_invalid");
    }
    const cap = capture();
    expect(runRobotics(["policy-check", "--policy", "dex_arm_01_act", "--expect-dof", "26"], { cwd: repoRoot })).toBe(1);
    cap.restore();
    expect(cap.out()).toContain("policy.dof_mismatch");
  });
  it("refuses a missing module, an outside-workspace path and usage errors", async () => {
    const root = await mkdtemp(join(tmpdir(), "dirgha-policy-empty-"));
    dirs.push(root);
    const cap = capture();
    expect(runRobotics(["policy-check", "--policy", "no_such_policy"], { cwd: root })).toBe(1);
    expect(cap.out()).toContain("policy_module_missing");
    cap.restore();
    const cap2 = capture();
    expect(runRobotics(["policy-check", "--policy", "../../outside.py"], { cwd: root })).toBe(1);
    expect(cap2.out()).toContain("policy_module_outside_workspace");
    cap2.restore();
    const cap3 = capture();
    expect(runRobotics(["policy-check"], { cwd: root })).toBe(2);
    expect(runRobotics(["policy-check", "--policy", "x", "--bogus"], { cwd: root })).toBe(2);
    cap3.restore();
  });
});