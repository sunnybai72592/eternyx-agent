"""Linux PTY driver for one synthetic cognitive console prompt per process."""
import errno
import json
import os
import pty
import re
import select
import signal
import subprocess
import sys
import time

def main():
    node, cli, mode, *args = sys.argv[1:]
    if mode not in ("accept", "decline") or args[0] not in ("prepare", "approve", "purge"):
        raise ValueError("unsupported acceptance command")
    verb = {"prepare": "RETAIN", "approve": "APPROVE", "purge": "PURGE"}[args[0]]
    pattern = re.compile(rb"(?:^|\r?\n)Type (" + verb.encode() + rb" [0-9a-f]{64})\r?\n")
    master, slave = pty.openpty()
    child = None
    transcript = bytearray()
    offset = prompts = 0
    deadline = time.monotonic() + 10
    try:
        child = subprocess.Popen([node, cli, *args], stdin=slave, stdout=slave, stderr=slave,
                                 start_new_session=True, close_fds=True)
        os.close(slave)
        slave = None
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError("cognitive terminal timed out")
            ready, _, _ = select.select([master], [], [], min(remaining, 0.2))
            if not ready:
                if child.poll() is not None:
                    break
                continue
            try:
                chunk = os.read(master, 8192)
            except OSError as exc:
                if exc.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            transcript.extend(chunk)
            if len(transcript) > 524288:
                raise RuntimeError("terminal output limit")
            match = pattern.search(transcript, offset)
            if match is not None:
                prompts += 1
                if prompts != 1:
                    raise RuntimeError("duplicate prompt")
                offset = match.end()
                os.write(master, (match.group(1) if mode == "accept" else b"DECLINE") + b"\n")
        status = child.wait(timeout=max(0.1, deadline-time.monotonic()))
        if prompts != 1 or status != (0 if mode == "accept" else 2):
            raise RuntimeError(f"unexpected exit {status}, prompts {prompts}")
        messages = []
        for line in transcript.decode("utf-8", errors="strict").splitlines():
            if line.startswith("{"):
                messages.append(json.loads(line))
        if len(messages) != 2:
            raise RuntimeError("expected exact review and terminal result")
        print(json.dumps(messages[-1], ensure_ascii=True))
    except Exception:
        sys.stderr.write(transcript[-10000:].decode("utf-8", errors="replace"))
        raise
    finally:
        if slave is not None:
            os.close(slave)
        os.close(master)
        if child is not None and child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait(timeout=5)

if __name__ == "__main__":
    main()
