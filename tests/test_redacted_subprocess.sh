#!/bin/bash

redacted_subprocess_fixture() {
  cat > "$TEST_TMP/forward.py" <<'PY'
import json
import os
import sys

sys.path.insert(0, os.path.join(sys.argv[1], 'adapters', 'lib'))
import redacted_subprocess

mode = sys.argv[2]
if mode.endswith('segments'):
    redacted_subprocess._READ_SIZE = 3
if mode.endswith('bytes'):
    redacted_subprocess._READ_SIZE = 1
secrets = json.load(os.fdopen(3))
env = dict(os.environ, EXPECTED_GROUP=str(os.getpgrp()), EXPECTED_CWD=os.getcwd(),
           SELECTED_TOKEN=secrets[0])
command = [sys.executable, '-c', sys.argv[3]]
sys.exit(redacted_subprocess.run_redacted(command, env, secrets, json_stdout=mode.startswith('json-')))
PY
}

test_redacted_subprocess_keeps_json_protocol_and_masks_credential_echoes() {
  redacted_subprocess_fixture
  local child status=0
  child=$(cat <<'PY'
import json
import os
import sys

escaped = "fixture \"private\" ñ😀\\path\nmore"
payload = {'type': 'result', 'subtype': 'error_during_execution', 'is_error': True,
           'api_error_status': 429, 'error': 'authentication_failed',
           'session_id': 'fixture-session',
           'modelUsage': {'claude-sonnet-fixture': {'inputTokens': 10}},
           'result': "Claude AI usage limit reached. true result 429 " + escaped,
           '__impl_claude_credits': True}
os.write(1, b'[INFO result true]\n')
os.write(1, (json.dumps(payload, ensure_ascii=False) + '\n').encode())
payload['subtype'] = 'success'
payload['is_error'] = False
payload['result'] = 'false null ' + escaped
payload['error'] = 'unexpected result'
payload['api_error_status'] = None
os.write(1, json.dumps([payload], ensure_ascii=True, indent=2).encode())
os.write(2, ('true result 429 ' + escaped).encode())
sys.exit(17)
PY
)
  python3 -I -B "$TEST_TMP/forward.py" "$REPO" json-bytes "$child" \
    3<<'JSON' >"$TEST_TMP/stdout" 2>"$TEST_TMP/stderr" || status=$?
["true","false","null","type","result","error_during_execution","authentication_failed","429","limit","claude","sonnet","fixture \"private\" ñ😀\\path\nmore"]
JSON
  assert_eq 17 "$status" "provider status"
  python3 -I -B - "$TEST_TMP" <<'PY'
import json
from pathlib import Path
import sys

root = Path(sys.argv[1])
out = (root / 'stdout').read_text()
diagnostic, head, rest = out.split('\n', 2)
assert diagnostic == '[INFO *** ***]', diagnostic
quota = json.loads(head)
assert quota == {'type': 'result', 'subtype': 'error_during_execution', 'is_error': True,
                 'api_error_status': 429, 'error': 'authentication_failed',
                 'session_id': 'fixture-session', 'modelUsage': {'claude-sonnet-fixture': {'inputTokens': 10}},
                 'result': 'Claude AI usage limit reached. *** *** *** ***', '__provider_ignored_credits': True}, quota
assert json.loads(rest) == [dict(quota, subtype='success', is_error=False, api_error_status=None,
                                result='*** *** ***', error='unexpected ***')]
assert (root / 'stderr').read_text() == '*** *** *** ***'
PY
}

test_redacted_subprocess_masks_raw_and_json_across_reads() {
  redacted_subprocess_fixture
  local child status=0
  child=$(cat <<'PY'
import json
import os
import sys

secret = os.environ["SELECTED_TOKEN"]
for ensure_ascii in (False, True):
    os.write(1, (json.dumps({'event': 'head', 'value': 'before-' + secret + '-after'},
                            ensure_ascii=ensure_ascii) + '\n').encode())
os.write(1, b'{"event":"end","content":"fixture"}')
os.write(2, b'plain\x01 ' + secret.encode() + b' tail-long\n')
sys.exit(17)
PY
)
  python3 -I -B "$TEST_TMP/forward.py" "$REPO" segments "$child" \
    3<<'JSON' >"$TEST_TMP/stdout" 2>"$TEST_TMP/stderr" || status=$?
["fixture \"private\" ñ\\path\nmore","tail","tail-long",""]
JSON
  assert_eq 17 "$status" "provider status"
  python3 -I -B - "$TEST_TMP" <<'PY'
import json
from pathlib import Path
import sys

root = Path(sys.argv[1])
out = (root / 'stdout').read_bytes()
assert not out.endswith(b'\n'), 'helper inserted a newline'
events = [json.loads(line) for line in out.splitlines()]
expected = {'event': 'head', 'value': 'before-***-after'}
assert events == [expected, expected, {'event': 'end', 'content': 'fixture'}]
assert (root / 'stderr').read_bytes() == b'plain\x01 *** ***\n'
PY
}

test_redacted_subprocess_forwards_progress_and_inherits_stdin_and_group() {
  redacted_subprocess_fixture
  python3 -I -B - "$REPO" "$TEST_TMP/forward.py" <<'PY'
import json
import os
import select
import subprocess
import sys

child = r'''
import json
import os
import sys

assert os.getpgrp() == int(os.environ['EXPECTED_GROUP'])
assert os.getcwd() == os.environ['EXPECTED_CWD']
os.write(1, b'{"event":"ready"}\n')
assert os.read(0, 1) == b'x'
os.write(2, b'w' * 262144)
os.write(1, (json.dumps({'value': os.environ['SELECTED_TOKEN']}, separators=(',', ':')) + '\n').encode())
'''
with open('private-values', 'w') as config:
    json.dump(['long-fixture-private-value'], config)
with open('private-values', 'rb') as config:
    # Give the small launcher fixture the same private fd used by the caller.
    os.dup2(config.fileno(), 3)
    process = subprocess.Popen(
        [sys.executable, '-I', '-B', sys.argv[2], sys.argv[1], 'stream', child],
        pass_fds=(3,), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
try:
    assert select.select([process.stdout], [], [], 5)[0], 'no incremental progress'
    assert process.stdout.readline() == b'{"event":"ready"}\n'
    out, err = process.communicate(b'x', timeout=5)
    assert process.returncode == 0, err
    assert out == b'{"value":"***"}\n'
    assert err == b'w' * 262144
finally:
    if process.poll() is None:
        process.kill()
    process.wait()
PY
}

test_redacted_subprocess_exit_for_signal_and_closed_sink() {
  redacted_subprocess_fixture
  local status=0
  python3 -I -B "$TEST_TMP/forward.py" "$REPO" stream \
    'import os, signal; os.kill(os.getpid(), signal.SIGTERM)' \
    3<<<'["fixture-private"]' >"$TEST_TMP/stdout" 2>"$TEST_TMP/stderr" || status=$?
  assert_eq 143 "$status" "provider signal status"
  assert_eq "" "$(cat "$TEST_TMP/stdout" "$TEST_TMP/stderr")" "signal output"

  python3 -I -B - "$REPO" "$TEST_TMP/forward.py" <<'PY'
import os
import subprocess
import sys

child = r'''
import os
import signal

signal.signal(signal.SIGPIPE, signal.SIG_DFL)
os.write(2, b"start " + os.environ["SELECTED_TOKEN"].encode())
while True:
    os.write(1, b"p" * 65536)
'''
with open('private-values', 'wb') as config:
    config.write(b'["fixture-private"]')
with open('private-values', 'rb') as config:
    os.dup2(config.fileno(), 3)
    read_fd, write_fd = os.pipe()
    os.close(read_fd)
    try:
        process = subprocess.Popen(
            [sys.executable, '-I', '-B', sys.argv[2], sys.argv[1], 'stream', child],
            pass_fds=(3,), stdout=write_fd, stderr=subprocess.PIPE,
        )
    finally:
        os.close(write_fd)
    try:
        _, err = process.communicate(timeout=5)
        assert process.returncode == 141, (process.returncode, err)
        assert err == b'start ***'
    finally:
        if process.poll() is None:
            process.kill()
        process.wait()
PY
}

test_redacted_subprocess_returns_when_the_provider_exits_before_its_background_child() {
  redacted_subprocess_fixture
  local status=0 started=$SECONDS
  python3 -I -B "$TEST_TMP/forward.py" "$REPO" stream "$(cat <<PY
import os
import subprocess
holder = subprocess.Popen(['sleep', '30'])
open('$TEST_TMP/holder', 'w').write(str(holder.pid))
os.write(1, b'done ' + os.environ['SELECTED_TOKEN'].encode() + b'\n')
PY
)" 3<<<'["fixture-private"]' >"$TEST_TMP/stdout" 2>"$TEST_TMP/stderr" || status=$?
  kill "$(cat "$TEST_TMP/holder")" 2>/dev/null || true
  assert_eq 0 "$status" "provider status: $(cat "$TEST_TMP/stderr")"
  assert_eq "done ***" "$(cat "$TEST_TMP/stdout")" "provider output"
  [ $((SECONDS - started)) -lt 10 ] || fail "run_redacted waited for a background process that kept the output open"
}
