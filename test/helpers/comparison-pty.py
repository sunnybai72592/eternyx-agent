"""Disposable real PTY acceptance driver; only fixed synthetic test approvals."""
import errno
import json
import os
import pty
import re
import select
import subprocess
import sys
import time

def main():
    node, cli, mode, output, *args = sys.argv[1:]
    if mode not in ("complete", "cancel"):
        raise ValueError("unsupported acceptance mode")
    master, slave = pty.openpty()
    child = None
    transcript = bytearray()
    prompts = []
    offset = 0
    pattern = re.compile(rb"Type (APPROVE [0-9a-f]{64}) or anything else to cancel: ")
    deadline = time.monotonic() + 30
    try:
        child = subprocess.Popen([node, cli, *args], stdin=slave, stdout=slave, stderr=slave,
                                 start_new_session=True, close_fds=True)
        os.close(slave)
        slave = None
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError("terminal acceptance timed out")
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
            while True:
                match = pattern.search(transcript, offset)
                if match is None:
                    break
                offset = match.end()
                if len(prompts) >= 4 or os.path.lexists(output):
                    raise RuntimeError("unexpected prompt or premature publication")
                token = bytes(match.group(1))
                if token in prompts:
                    raise RuntimeError("duplicate approval prompt")
                prompts.append(token)
                answer = b"CANCEL" if mode == "cancel" and len(prompts) == 4 else token
                os.write(master, answer + b"\n")
        status = child.wait(timeout=max(0.1, deadline - time.monotonic()))
        if len(prompts) != 4 or status != (0 if mode == "complete" else 2):
            raise RuntimeError(f"unexpected terminal exit {status}, prompts {len(prompts)}")
        text = transcript.decode("utf-8", errors="strict")
        if mode == "complete":
            if '"stage": "publication-result"' not in text or '"state": "completed"' not in text:
                raise RuntimeError("missing publication result")
        elif '"state": "cancelled"' not in text:
            raise RuntimeError("missing cancellation")
        print(json.dumps({"exitCode": status, "prompts": len(prompts)}))
    except Exception:
        # Transcript contains synthetic fixtures only; bounded diagnostic.
        sys.stderr.write(transcript[-12000:].decode("utf-8", errors="replace"))
        raise
    finally:
        if slave is not None:
            os.close(slave)
        os.close(master)
        if child is not None and child.poll() is None:
            child.kill()
            child.wait(timeout=5)

if __name__ == "__main__":
    main()
