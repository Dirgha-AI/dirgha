from . import swarm_runtime


def _cmd_run(args):
    return swarm_runtime.run_swarm(
        args.state_dir, args.spec, adapter=args.adapter, workers=args.workers, workdir=args.workdir,
        repo_dir=args.repo, ttl_s=args.ttl_s, timeout_s=args.timeout_s,
    )


def _cmd_worker(args):
    return swarm_runtime.worker_loop(
        args.state_dir, args.root, worker=args.worker, workdir=args.workdir,
        ttl_s=args.ttl_s, idle_exit_s=args.idle_exit_s,
    )


def register(swarm_subparsers):
    run = swarm_subparsers.add_parser("run", help="run a SwarmSpec end to end with worker subprocesses")
    run.add_argument("spec")
    run.add_argument("--adapter", default="shared-host", choices=("local", "shared-host"))
    run.add_argument("--workers", type=int, default=None)
    run.add_argument("--workdir", default=None)
    run.add_argument("--repo", default=None)
    run.add_argument("--ttl-s", type=int, default=30)
    run.add_argument("--timeout-s", type=float, default=120)
    run.set_defaults(handler=_cmd_run)
    worker = swarm_subparsers.add_parser("worker", help="claim and execute ready nodes for a swarm run")
    worker.add_argument("--root", required=True)
    worker.add_argument("--worker", required=True)
    worker.add_argument("--workdir", required=True)
    worker.add_argument("--ttl-s", type=int, default=30)
    worker.add_argument("--idle-exit-s", type=float, default=5.0)
    worker.set_defaults(handler=_cmd_worker)
    return run
