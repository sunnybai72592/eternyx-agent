"""Bounded Linux PTY driver for synthetic specialist operator acceptance."""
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

def objects(raw):
    text = raw.decode("utf-8", errors="strict").replace("\r\n", "\n")
    decoder = json.JSONDecoder()
    result = []
    for match in re.finditer(r"(?m)^\{", text):
        try:
            value, _ = decoder.raw_decode(text[match.start():])
        except ValueError:
            continue
        result.append(value)
    return result

def main():
    node, cli, decision, *args = sys.argv[1:]
    if decision not in ("accept", "decline") or args[0] != "--local-rehearsal":
        raise ValueError("unsupported synthetic test command")
    verbs = {"prepare": "RETAIN", "execute": "APPROVE", "publish": "APPROVE",
             "cancel": "CANCEL", "recover": "RECOVER", "observe-report": "OBSERVE",
             "cancel-report": "CANCEL"}
    verb = verbs[args[1]]
    pattern = re.compile(rb"(?:^|\r?\n)Type exactly: (" + verb.encode() + rb" [0-9a-f]{64})\r?\n")
    master, slave = pty.openpty()
    child = None
    data = bytearray()
    prompts = offset = 0
    deadline = time.monotonic() + 12
    try:
        child = subprocess.Popen([node, cli, *args], stdin=slave, stdout=slave, stderr=slave,
                                 start_new_session=True, close_fds=True)
        os.close(slave)
        slave = None
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError("specialist terminal timed out")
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
            data.extend(chunk)
            if len(data) > 1048576:
                raise RuntimeError("terminal output limit")
            match = pattern.search(data, offset)
            if match is not None:
                prompts += 1
                if prompts != 1:
                    raise RuntimeError("duplicate review prompt")
                reviews = objects(data[:match.start()])
                if len(reviews) != 1:
                    raise RuntimeError("exact review must precede prompt")
                v = reviews[0]
                digest = v.get("retentionHash") if verb == "RETAIN" else v.get("reviewHash") or v.get("record", {}).get("reviewHash")
                if match.group(1).decode() != verb + " " + str(digest):
                    raise RuntimeError("prompt does not match displayed review")
                offset = match.end()
                os.write(master, (match.group(1) if decision == "accept" else b"DECLINE") + b"\n")
        status = child.wait(timeout=max(0.1, deadline-time.monotonic()))
        if prompts != 1 or status != (0 if decision == "accept" else 2):
            raise RuntimeError(f"unexpected exit {status}, prompts {prompts}")
        messages = objects(data)
        if len(messages) != 2:
            raise RuntimeError("expected review and final result")
        print(json.dumps(messages[-1], ensure_ascii=True))
    except Exception:
        sys.stderr.write(data[-10000:].decode("utf-8", errors="replace"))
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
