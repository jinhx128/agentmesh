"""Bounded outer PTY used by real terminal integration tests."""
import errno
import json
import os
import pty
import select
import signal
import subprocess
import sys
import termios
import time


def main() -> None:
    """Run Node with a controlling terminal and report terminal restoration."""
    pid, descriptor = pty.fork()
    if pid == 0:
        if sys.argv[3] == "parent_exit":
            # Keep a shell-like session owner alive after the CLI dies. Killing
            # the session leader itself hangs up the terminal at the OS level.
            child = subprocess.Popen([sys.argv[1], sys.argv[2]])
            print(f"CHILD_PID {child.pid}", flush=True)
            child.wait()
            time.sleep(3)
            os._exit(0)
        os.execv(sys.argv[1], [sys.argv[1], sys.argv[2]])
    before = termios.tcgetattr(descriptor)
    output = bytearray()
    sent = False
    ended = False
    deadline = time.monotonic() + 15
    try:
        while time.monotonic() < deadline:
            if not select.select([descriptor], [], [], 0.1)[0]:
                continue
            try:
                chunk = os.read(descriptor, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    ended = True
                    break
                raise
            if not chunk:
                ended = True
                break
            output.extend(chunk)
            if not sent and b"READY" in output:
                sent = True
                payload = {"input": b"hello", "interrupt": b"\x03",
                           "suspend": b"\x1a", "timeout": b"",
                           "helper_exit": b"", "parent_exit": b""}[sys.argv[3]]
                os.write(descriptor, payload)
                if sys.argv[3] == "parent_exit":
                    line = output.decode().split("CHILD_PID ")[1].splitlines()[0]
                    os.kill(int(line.strip()), signal.SIGKILL)
        if not ended:
            os.kill(pid, signal.SIGTERM)
        after = termios.tcgetattr(descriptor)
        if sys.argv[3] == "parent_exit":
            cleanup_deadline = time.monotonic() + 3
            while after != before and time.monotonic() < cleanup_deadline:
                time.sleep(0.05)
                after = termios.tcgetattr(descriptor)
    finally:
        os.close(descriptor)
        _, status = os.waitpid(pid, 0)
    print(json.dumps({"output": output.decode("utf-8", errors="replace"),
                      "restored": before == after, "status": status,
                      "sent": sent, "ended": ended}))


if __name__ == "__main__":
    main()
