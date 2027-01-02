#!/usr/bin/env python3
"""Drive the dirgha TUI through a PTY with scripted keystrokes; emit raw + clean text."""
import fcntl, json, os, pty, re, select, struct, subprocess, sys, termios, time


def clean(s):
    s = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", s)
    s = re.sub(r"\x1b\][^\x07]*\x07", "", s)
    return s.replace("\r", "")


def main():
    spec = json.loads(sys.argv[1])
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", spec.get("rows", 40), spec.get("cols", 120), 0, 0))
    env = dict(os.environ)
    env.update(spec.get("env", {}))
    p = subprocess.Popen(spec["cmd"], stdin=slave, stdout=slave, stderr=slave, cwd=spec["cwd"], env=env, close_fds=True)
    os.close(slave)
    buf = bytearray()

    def drain(seconds):
        end = time.time() + seconds
        while time.time() < end:
            r, _, _ = select.select([master], [], [], 0.05)
            if master in r:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    return
                if not data:
                    return
                buf.extend(data)

    def text():
        return clean(buf.decode("utf-8", "replace"))

    def wait_for(marker, seconds):
        end = time.time() + seconds
        while time.time() < end:
            drain(0.2)
            if marker in text():
                return True
        return False

    for step in spec.get("steps", []):
        if step.get("wait_for"):
            wait_for(step["wait_for"], step.get("timeout", 15))
        if step.get("text"):
            os.write(master, step["text"].encode())
        if step.get("keys"):
            os.write(master, step["keys"].encode())
        drain(step.get("wait", 0.6))
    try:
        p.kill()
    except Exception:
        pass
    try:
        p.wait(timeout=3)
    except Exception:
        pass
    try:
        os.close(master)
    except OSError:
        pass
    sys.stdout.write(json.dumps({"raw": buf.decode("utf-8", "replace"), "clean": text()}))


if __name__ == "__main__":
    main()
