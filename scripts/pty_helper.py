#!/usr/bin/env python3
"""Minimal macOS PTY bridge for Spacefold Desk embedded SSH sessions.

Protocol (NDJSON over stdin/stdout):
  stdin  -> {"type": "data", "b64": "<base64 bytes>"}
         -> {"type": "resize", "cols": 100, "rows": 32}
  stdout -> {"type": "data", "b64": "<base64 bytes>"}
         -> {"type": "exit", "code": 0}
"""

import base64
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios


def set_winsize(fd: int, rows: int, cols: int) -> None:
    rows = max(5, min(200, int(rows)))
    cols = max(20, min(500, int(cols)))
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    except OSError:
        pass


def emit(payload: dict) -> None:
    line = json.dumps(payload, separators=(",", ":")) + "\n"
    try:
        os.write(1, line.encode("utf-8"))
    except OSError:
        pass


def main() -> int:
    if len(sys.argv) < 4:
        emit({"type": "exit", "code": 2, "reason": "Usage: pty_helper.py <cols> <rows> <cmd> [args...]"})
        return 2

    cols = int(sys.argv[1])
    rows = int(sys.argv[2])
    cmd = sys.argv[3:]

    pid, master_fd = pty.fork()
    if pid == 0:
        env = os.environ.copy()
        env.setdefault("TERM", "xterm-256color")
        env.setdefault("COLORTERM", "truecolor")
        try:
            os.execvpe(cmd[0], cmd, env)
        except OSError as exc:
            sys.stderr.write(f"Failed to exec {cmd[0]}: {exc}\n")
            os._exit(127)

    set_winsize(master_fd, rows, cols)

    def handle_term(_sig, _frame) -> None:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass

    signal.signal(signal.SIGTERM, handle_term)
    signal.signal(signal.SIGINT, handle_term)

    stdin_fd = 0
    stdin_buf = b""
    stdin_open = True

    try:
        while True:
            watch = [master_fd]
            if stdin_open:
                watch.append(stdin_fd)
            try:
                readable, _, _ = select.select(watch, [], [], 0.2)
            except (InterruptedError, ValueError):
                continue

            if master_fd in readable:
                try:
                    chunk = os.read(master_fd, 8192)
                except OSError:
                    chunk = b""
                if not chunk:
                    break
                emit({"type": "data", "b64": base64.b64encode(chunk).decode("ascii")})

            if stdin_open and stdin_fd in readable:
                try:
                    incoming = os.read(stdin_fd, 8192)
                except OSError:
                    incoming = b""
                if not incoming:
                    stdin_open = False
                    try:
                        os.kill(pid, signal.SIGHUP)
                    except OSError:
                        pass
                    continue
                stdin_buf += incoming
                while b"\n" in stdin_buf:
                    raw_line, stdin_buf = stdin_buf.split(b"\n", 1)
                    if not raw_line.strip():
                        continue
                    try:
                        msg = json.loads(raw_line.decode("utf-8"))
                    except Exception:
                        continue
                    msg_type = msg.get("type")
                    if msg_type == "data":
                        b64 = msg.get("b64", "")
                        if isinstance(b64, str) and b64:
                            try:
                                os.write(master_fd, base64.b64decode(b64))
                            except OSError:
                                pass
                    elif msg_type == "resize":
                        set_winsize(master_fd, msg.get("rows", rows), msg.get("cols", cols))

            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                # Drain any remaining buffered PTY output
                while True:
                    r, _, _ = select.select([master_fd], [], [], 0.02)
                    if not r:
                        break
                    try:
                        chunk = os.read(master_fd, 8192)
                    except OSError:
                        break
                    if not chunk:
                        break
                    emit({"type": "data", "b64": base64.b64encode(chunk).decode("ascii")})
                code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
                emit({"type": "exit", "code": code})
                return 0
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        try:
            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == 0:
                os.kill(pid, signal.SIGTERM)
        except OSError:
            pass

    emit({"type": "exit", "code": 0})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
