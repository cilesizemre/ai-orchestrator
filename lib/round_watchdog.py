import os
from pathlib import Path
import signal
import subprocess
import sys
import time


def parent_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    try:
        state = subprocess.run(
            ['/bin/ps', '-o', 'stat=', '-p', str(pid)], capture_output=True,
            timeout=0.2,
        ).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return True
    return not state.startswith(b'Z')


def watch(parent, timeout, grace, marker):
    group = os.getpgrp()
    deadline = time.monotonic() + timeout
    timed_out = False
    while parent_alive(parent):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            timed_out = True
            break
        time.sleep(min(1, remaining))

    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    if timed_out:
        try:
            marker.touch()
        except OSError as error:
            print(f'impl: cannot record round timeout: {error}', file=sys.stderr)
    os.killpg(group, signal.SIGTERM)
    time.sleep(grace)
    os.killpg(group, signal.SIGKILL)


if __name__ == '__main__':
    watch(int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), Path(sys.argv[4]))
