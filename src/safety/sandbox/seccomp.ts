/**
 * Minimal seccomp-BPF filter for the Linux bwrap tier.
 *
 * bubblewrap's `--seccomp FD` expects a raw array of `struct sock_filter`
 * instructions (8 bytes each: u16 code, u8 jt, u8 jf, u32 k). We build a
 * default-allow filter that:
 *   - kills the process if the syscall architecture does not match;
 *   - returns EPERM for namespace/mount/module/kernel-key/process-inspection
 *     syscalls that a contained command has no business calling;
 *   - returns ENOSYS for clone3 so glibc falls back to clone (newer glibc
 *     treats EPERM on clone3 as a hard thread-creation failure).
 *
 * This is deliberately small and auditable, not a full container policy.
 * Combined with bwrap's unshared user/net/pid/ipc/uts/cgroup namespaces and
 * read-only host mounts it removes the most direct kernel-surface escapes.
 */

const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JEQ_K = 0x15;
const BPF_RET_K = 0x06;

const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const SECCOMP_RET_ERRNO = 0x00050000;
const SECCOMP_RET_ALLOW = 0x7fff0000;

const EPERM = 1;
const ENOSYS = 38;

const AUDIT_ARCH_X86_64 = 0xc000003e;
const AUDIT_ARCH_AARCH64 = 0xc00000b7;

interface SyscallRule {
  nr: number;
  errno?: number;
}

const BLOCKED_X86_64: readonly SyscallRule[] = [
  { nr: 101 }, // ptrace
  { nr: 103 }, // syslog
  { nr: 135 }, // personality
  { nr: 153 }, // vhangup
  { nr: 154 }, // modify_ldt
  { nr: 155 }, // pivot_root
  { nr: 159 }, // adjtimex
  { nr: 161 }, // chroot
  { nr: 163 }, // acct
  { nr: 164 }, // settimeofday
  { nr: 165 }, // mount
  { nr: 166 }, // umount2
  { nr: 167 }, // swapon
  { nr: 168 }, // swapoff
  { nr: 169 }, // reboot
  { nr: 172 }, // iopl
  { nr: 173 }, // ioperm
  { nr: 175 }, // init_module
  { nr: 176 }, // delete_module
  { nr: 179 }, // quotactl
  { nr: 212 }, // lookup_dcookie
  { nr: 227 }, // clock_settime
  { nr: 246 }, // kexec_load
  { nr: 248 }, // add_key
  { nr: 249 }, // request_key
  { nr: 250 }, // keyctl
  { nr: 272 }, // unshare
  { nr: 298 }, // perf_event_open
  { nr: 300 }, // fanotify_init
  { nr: 303 }, // name_to_handle_at
  { nr: 304 }, // open_by_handle_at
  { nr: 305 }, // clock_adjtime
  { nr: 308 }, // setns
  { nr: 310 }, // process_vm_readv
  { nr: 311 }, // process_vm_writev
  { nr: 313 }, // finit_module
  { nr: 320 }, // kexec_file_load
  { nr: 321 }, // bpf
  { nr: 323 }, // userfaultfd
  { nr: 428 }, // open_tree
  { nr: 429 }, // move_mount
  { nr: 430 }, // fsopen
  { nr: 431 }, // fsconfig
  { nr: 432 }, // fsmount
  { nr: 433 }, // fspick
  { nr: 435, errno: ENOSYS }, // clone3
  { nr: 442 }, // mount_setattr
];

const BLOCKED_AARCH64: readonly SyscallRule[] = [
  { nr: 18 }, // lookup_dcookie
  { nr: 39 }, // umount2
  { nr: 40 }, // mount
  { nr: 41 }, // pivot_root
  { nr: 51 }, // chroot
  { nr: 58 }, // vhangup
  { nr: 60 }, // quotactl
  { nr: 89 }, // acct
  { nr: 92 }, // personality
  { nr: 97 }, // unshare
  { nr: 104 }, // kexec_load
  { nr: 105 }, // init_module
  { nr: 106 }, // delete_module
  { nr: 112 }, // clock_settime
  { nr: 116 }, // syslog
  { nr: 117 }, // ptrace
  { nr: 142 }, // reboot
  { nr: 170 }, // settimeofday
  { nr: 171 }, // adjtimex
  { nr: 217 }, // add_key
  { nr: 218 }, // request_key
  { nr: 219 }, // keyctl
  { nr: 224 }, // swapon
  { nr: 225 }, // swapoff
  { nr: 241 }, // perf_event_open
  { nr: 262 }, // fanotify_init
  { nr: 264 }, // name_to_handle_at
  { nr: 265 }, // open_by_handle_at
  { nr: 266 }, // clock_adjtime
  { nr: 268 }, // setns
  { nr: 270 }, // process_vm_readv
  { nr: 271 }, // process_vm_writev
  { nr: 273 }, // finit_module
  { nr: 280 }, // bpf
  { nr: 282 }, // userfaultfd
  { nr: 294 }, // kexec_file_load
  { nr: 428 }, // open_tree
  { nr: 429 }, // move_mount
  { nr: 430 }, // fsopen
  { nr: 431 }, // fsconfig
  { nr: 432 }, // fsmount
  { nr: 433 }, // fspick
  { nr: 435, errno: ENOSYS }, // clone3
  { nr: 449 }, // mount_setattr
];

function insn(code: number, jt: number, jf: number, k: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeUInt16LE(code, 0);
  buf.writeUInt8(jt, 2);
  buf.writeUInt8(jf, 3);
  buf.writeUInt32LE(k >>> 0, 4);
  return buf;
}

export interface SeccompProfile {
  arch: string;
  auditArch: number;
  rules: readonly SyscallRule[];
  buffer: Buffer;
}

function profileFor(arch: string): SeccompProfile | null {
  let auditArch: number;
  let rules: readonly SyscallRule[];
  if (arch === 'x64' || arch === 'x86_64') {
    auditArch = AUDIT_ARCH_X86_64;
    rules = BLOCKED_X86_64;
  } else if (arch === 'arm64' || arch === 'aarch64') {
    auditArch = AUDIT_ARCH_AARCH64;
    rules = BLOCKED_AARCH64;
  } else {
    return null;
  }

  const parts: Buffer[] = [
    // Load seccomp_data.arch (offset 4).
    insn(BPF_LD_W_ABS, 0, 0, 4),
    // If arch matches, skip the kill instruction; otherwise fall through.
    insn(BPF_JMP_JEQ_K, 1, 0, auditArch),
    insn(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS),
    // Load seccomp_data.nr (offset 0).
    insn(BPF_LD_W_ABS, 0, 0, 0),
  ];
  for (const rule of rules) {
    parts.push(insn(BPF_JMP_JEQ_K, 0, 1, rule.nr));
    parts.push(
      insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | (rule.errno ?? EPERM)),
    );
  }
  parts.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW));

  return {
    arch,
    auditArch,
    rules,
    buffer: Buffer.concat(parts),
  };
}

/**
 * Build the BPF filter for the given Node architecture (defaults to the
 * running process). Returns null on architectures we have no table for so
 * the adapter can report `seccomp: false` honestly instead of installing a
 * wrong-arch filter.
 */
export function buildSeccompFilter(arch: string = process.arch): Buffer | null {
  return profileFor(arch)?.buffer ?? null;
}

export function seccompProfile(arch: string = process.arch): SeccompProfile | null {
  return profileFor(arch);
}

export function seccompSupported(arch: string = process.arch): boolean {
  return profileFor(arch) !== null;
}
