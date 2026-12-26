#!/usr/bin/env python3
"""Headless Codex transport with broker-owned workspace mutations."""

import argparse
import fnmatch
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import queue
import re
import secrets
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time

PROTECTED_FILE = Path(__file__).resolve().parent.parent / 'config' / 'protected-paths'
SCALE = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
BASE_READ = {'ls', 'cat', 'head', 'tail', 'wc', 'rg', 'grep', 'find'}
FORBIDDEN = {'rm', 'rmdir', 'mv', 'sudo', 'security', 'sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh',
             'fish', 'env', 'eval', 'exec', 'xargs', 'perl', 'ruby', 'osascript', 'awk', 'gawk', 'nawk', 'mawk',
             'curl', 'wget', 'ssh', 'git-upload-pack'}
NODE = {'node', 'nodejs'}
PYTHON = {'python', 'pythonw', 'pypy'}
DENIED_PROGRAM = 'shell wrappers, interpreters and destructive executables are denied'
CONFIG = {
    'approval_policy': 'never', 'approvals_reviewer': 'user',
    'sandbox_mode': 'read-only', 'default_permissions': ':read-only',
    'forced_login_method': 'chatgpt', 'agents.enabled': False,
    'model_provider': 'openai', 'mcp_servers': {}, 'notify': [],
    'web_search': 'disabled', 'shell_environment_policy.inherit': 'none',
    'features.apps': False, 'features.plugins': False, 'features.hooks': False,
    'features.multi_agent_v2': False,
    'features.browser_use': False, 'features.computer_use': False,
    'features.in_app_browser': False, 'features.image_generation': False,
    'features.memories': False, 'features.shell_snapshot': False,
    'project_doc_max_bytes': 0,
}


def load_protected():
    names = frozenset(line.strip().casefold() for line in PROTECTED_FILE.read_text().splitlines() if line.strip())
    if not names:
        raise ValueError(f'{PROTECTED_FILE} is empty')
    return names


PROTECTED = load_protected()


class Failure(Exception):
    def __init__(self, message, code=2, info=None):
        super().__init__(message)
        self.code = code
        self.info = info


class RoundTimeout(Failure):
    def __init__(self):
        super().__init__('Codex round timed out')


class Interrupted(Failure):
    pass


def codex_error_info(error):
    if isinstance(error, dict):
        return error.get('codexErrorInfo')
    return None


def object_field(value, key):
    result = value.get(key)
    if not isinstance(result, dict):
        raise Failure('Codex returned an invalid ' + key + ' object')
    return result


def emit(value):
    print(json.dumps(value, ensure_ascii=False), flush=True)


def trusted_git_env():
    count = os.environ.get('GIT_CONFIG_COUNT', '')
    if not re.fullmatch(r'[1-9][0-9]*', count):
        raise Failure('trusted Git environment missing')
    keys = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT']
    keys += [f'GIT_CONFIG_{kind}_{n}' for n in range(int(count)) for kind in ('KEY', 'VALUE')]
    missing = [k for k in keys if k not in os.environ]
    if missing:
        raise Failure('trusted Git environment incomplete: ' + missing[0])
    return {k: os.environ[k] for k in keys}


NETWORK_ENV_KEYS = (
    'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy',
    'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
)


def clean_env():
    keys = ('HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'LANG', 'TMPDIR', 'CODEX_HOME')
    result = {k: os.environ[k] for k in keys if k in os.environ}
    result.update(trusted_git_env())
    result['TERM'] = 'dumb'
    return result


def server_env():
    base = clean_env()
    env = dict(base)
    for key in NETWORK_ENV_KEYS:
        value = os.environ.get(key, '')
        if value:
            env[key] = value
    for key in filter(None, os.environ.get('AI_IMPL_ACCOUNT_ENV', '').split(',')):
        if key in os.environ and key not in base:
            env[key] = os.environ[key]
    return env


def toml(value):
    if isinstance(value, dict):
        return '{' + ','.join(json.dumps(k) + '=' + toml(v) for k, v in value.items()) + '}'
    return json.dumps(value)


def config_args(config):
    return [part for key, value in config.items() for part in ('-c', key + '=' + toml(value))]


def program_family(name):
    return re.split(r'[-.]?[0-9]', name.casefold(), maxsplit=1)[0]


def git_command(executable, argv):
    if len(argv) < 2 or argv[1] not in ('status', 'diff', 'log', 'show'):
        raise Failure('only git status, diff, log and show are allowed')
    if any(re.match(r'^-[cC]', x) or x.startswith('--no-index') for x in argv[2:]):
        raise Failure('git context overrides are denied')
    if argv[1] == 'status':
        return [executable] + argv[1:]
    return [executable, argv[1], '--no-ext-diff', '--no-textconv'] + argv[2:]


def runs_test_runner(families, argv):
    if families & NODE and not (len(argv) > 1 and argv[1] == '--test'):
        return False
    if families & PYTHON and not (len(argv) > 2 and argv[1:3] in (['-m', 'pytest'], ['-m', 'unittest'])):
        return False
    return not any(x in ('-e', '-c', '--eval', '--print', '-p', '--import', '--require', '-r') or x.startswith(('--eval=', '--import=', '--require=')) for x in argv[1:])


def valid_session(value):
    return isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', value)


class Policy:
    def __init__(self, repo, allow=()):
        self.repo = Path(repo).resolve(strict=True)
        self.allow = allow
        self.protected = None

    def protected_sandbox_paths(self):
        if self.protected is None:
            self.protected = protected_paths(self.repo)
        return self.protected

    def path(self, name):
        if not isinstance(name, str) or not name or '\\' in name or any(ord(c) < 32 for c in name):
            raise Failure('invalid file path')
        path = PurePosixPath(name)
        if path.is_absolute() or '..' in path.parts or '.' in name.split('/'):
            raise Failure('file path must be a repo-relative descendant without traversal')
        if any(p.casefold() in PROTECTED for p in path.parts):
            raise Failure('agent configuration and git paths are protected')
        if name.casefold().endswith('.meta'):
            raise Failure('Unity .meta files are protected')
        current = self.repo
        for part in path.parts:
            current = current / part
            if current.is_symlink():
                raise Failure('symlink file paths are not allowed')
        return path.parts

    def parent_fd(self, parts, create=False):
        fd = os.open(self.repo, os.O_RDONLY | os.O_DIRECTORY)
        try:
            for part in parts[:-1]:
                if create:
                    try:
                        os.mkdir(part, 0o755, dir_fd=fd)
                    except FileExistsError:
                        pass
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                os.close(fd)
                fd = child
            return fd
        except BaseException:
            os.close(fd)
            raise

    def read(self, name):
        parts = self.path(name)
        parent = self.parent_fd(parts)
        try:
            fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW, dir_fd=parent)
            with os.fdopen(fd, 'rb') as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 4 * 1024 * 1024:
                    raise Failure('file must be regular, unlinked elsewhere, and at most 4 MiB')
                data = source.read()
            return {'content': data.decode('utf-8'), 'sha256': hashlib.sha256(data).hexdigest()}
        finally:
            os.close(parent)

    def write(self, name, content, expected_sha256):
        parts = self.path(name)
        if not isinstance(content, str) or len(content.encode('utf-8')) > 4 * 1024 * 1024:
            raise Failure('content must be UTF-8 text at most 4 MiB')
        if expected_sha256 is not None and not (isinstance(expected_sha256, str) and re.fullmatch('[0-9a-f]{64}', expected_sha256)):
            raise Failure('expected_sha256 must be a SHA-256 or null for a new file')
        parent = self.parent_fd(parts, create=expected_sha256 is None)
        temp = '.impl-write-' + secrets.token_hex(16)
        try:
            previous = None
            mode = 0o644
            try:
                fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW, dir_fd=parent)
                with os.fdopen(fd, 'rb') as source:
                    previous = os.fstat(source.fileno())
                    if not stat.S_ISREG(previous.st_mode) or previous.st_nlink != 1 or previous.st_size > 4 * 1024 * 1024:
                        raise Failure('existing file must be regular and unlinked elsewhere')
                    data = source.read()
                    mode = stat.S_IMODE(previous.st_mode)
                    digest = hashlib.sha256(data).hexdigest()
            except FileNotFoundError:
                digest = None
            if digest != expected_sha256:
                raise Failure('file changed: read it again before writing')
            fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=parent)
            with os.fdopen(fd, 'wb') as target:
                target.write(content.encode('utf-8'))
                os.fchmod(target.fileno(), mode)
                target.flush()
                os.fsync(target.fileno())
            try:
                now = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                now = None
            if (now is None) != (previous is None) or (now and (now.st_ino, now.st_mtime_ns, now.st_size) != (previous.st_ino, previous.st_mtime_ns, previous.st_size)):
                raise Failure('file changed concurrently; write refused')
            if previous is None:
                os.link(temp, parts[-1], src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
            else:
                os.replace(temp, parts[-1], src_dir_fd=parent, dst_dir_fd=parent)
            return {'sha256': hashlib.sha256(content.encode('utf-8')).hexdigest()}
        finally:
            try:
                os.unlink(temp, dir_fd=parent)
            except FileNotFoundError:
                pass
            os.close(parent)

    def command(self, argv):
        if not isinstance(argv, list) or not argv or len(argv) > 256 or any(not isinstance(x, str) or '\x00' in x or '\n' in x or '\r' in x for x in argv):
            raise Failure('argv must be a nonempty string array')
        program = program_family(argv[0])
        if not re.fullmatch('[A-Za-z0-9][A-Za-z0-9._+-]*', argv[0]) or program in FORBIDDEN:
            raise Failure(DENIED_PROGRAM)
        if any(any(c in arg for c in ('`', '$', '>', '<', ';', '|', '&')) for arg in argv):
            raise Failure('shell syntax is not allowed')
        if any(re.match(r'^(--(output|pre|pre-glob|hostname-bin|ext-diff|textconv|config-env|git-dir|work-tree|exec-path)(=|$)|-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$)', arg) for arg in argv[1:]):
            raise Failure('flags that execute commands, change git context, or write output are denied')
        if argv[0] != 'git' and argv[0] not in BASE_READ and not any(fnmatch.fnmatchcase(shlex.join(argv), pattern) for pattern in self.allow):
            raise Failure('command is not in --allow')
        executable = shutil.which(argv[0])
        if not executable:
            raise Failure('executable not found: ' + argv[0])
        resolved = Path(executable).resolve()
        if resolved == self.repo or self.repo in resolved.parents:
            raise Failure('executables inside the writable workspace are denied')
        families = {program, program_family(resolved.name)}
        if families & FORBIDDEN:
            raise Failure(DENIED_PROGRAM)
        if 'git' in families:
            return git_command(str(resolved), argv)
        if families & (NODE | PYTHON) and not runs_test_runner(families, argv):
            raise Failure('interpreters require an explicitly allowed test-runner invocation without inline code')
        return [str(resolved)] + argv[1:]


def protected_paths(repo):
    paths = {name: 'read' for name in PROTECTED}
    pending = [Path(repo)]
    while pending:
        directory = pending.pop()
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    if entry.name.casefold() in PROTECTED:
                        paths[str(Path(entry.path).relative_to(repo))] = 'read'
                    elif entry.is_dir(follow_symlinks=False):
                        pending.append(Path(entry.path))
        except OSError:
            continue
    return paths


def sandbox_args(codex, policy):
    profile = 'ai-impl-' + secrets.token_hex(16)
    settings = {'default_permissions': profile, 'permissions.' + profile: {
        'extends': ':workspace', 'network': {'enabled': False},
        'filesystem': {':workspace_roots': policy.protected_sandbox_paths()}}}
    return [codex, 'sandbox', '-P', profile, '-C', str(policy.repo)] + config_args(settings)


def kill_group(proc, signum):
    try:
        os.killpg(proc.pid, signum)
    except ProcessLookupError:
        pass


def run_command(codex, policy, argv, timeout=120, deadline=None):
    command = policy.command(argv)
    env = clean_env()
    env.update({'GIT_OPTIONAL_LOCKS': '0', 'GIT_PAGER': 'cat'})
    args = sandbox_args(codex, policy) + ['--'] + command
    if argv[0] not in BASE_READ and argv[0] != 'git':
        policy.protected = None
    if deadline is not None and time.monotonic() >= deadline:
        raise RoundTimeout()
    proc = subprocess.Popen(args, cwd=policy.repo, env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=0, start_new_session=True)
    output, exceeded = bytearray(), threading.Event()
    def drain():
        total = 0
        with proc.stdout as stream:
            for chunk in iter(lambda: stream.read(4096), b''):
                total += len(chunk)
                output.extend(chunk)
                del output[:-64000]
                if total > 4 * 1024 * 1024:
                    exceeded.set()
                    kill_group(proc, signal.SIGKILL)
                    break
    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    try:
        limit = time.monotonic() + timeout
        if deadline is not None:
            limit = min(limit, deadline)
        try:
            proc.wait(timeout=max(0, limit - time.monotonic()))
        except subprocess.TimeoutExpired:
            if limit == deadline:
                raise RoundTimeout()
            raise Failure('command exceeded timeout')
        remaining = 1 if deadline is None else max(0, min(1, deadline - time.monotonic()))
        reader.join(timeout=remaining)
        if reader.is_alive():
            if deadline is not None and time.monotonic() >= deadline:
                raise RoundTimeout()
            raise Failure('command left an output stream open')
        if exceeded.is_set():
            raise Failure('command exceeded the 4 MiB output limit')
    except BaseException:
        kill_group(proc, signal.SIGKILL)
        try:
            proc.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            pass
        reader.join(timeout=0.5)
        raise
    return {'exit_code': proc.returncode, 'output': output.decode('utf-8', errors='replace')}


class Server:
    def __init__(self, codex, cwd, timeout=90, overrides=None, deadline=None):
        self.timeout = timeout
        self.deadline = deadline
        self.log = False
        self.serial = 0
        self.events = queue.Queue()
        self.handler = None
        self.round = None
        config = dict(CONFIG)
        config['shell_environment_policy.set'] = trusted_git_env()
        config.update(overrides or {})
        self.proc = subprocess.Popen([codex, 'app-server'] + config_args(config), cwd=cwd,
                                     env=server_env(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=sys.stderr, start_new_session=True)
        self.reader_thread = threading.Thread(target=self.reader, args=(self.proc.stdout, self.events), daemon=True)
        self.reader_thread.start()
        try:
            self.request('initialize', {'clientInfo': {'name': 'ai-orchestrator-impl', 'version': '1.0'},
                                       'capabilities': {'experimentalApi': True}})
            self.send({'method': 'initialized', 'params': {}})
            effective = self.request('config/read', {'includeLayers': False, 'cwd': str(cwd)}).get('config')
            if not isinstance(effective, dict):
                raise Failure('Codex config/read is unavailable; install Codex CLI 0.172.0 or newer')
            servers = effective.get('mcp_servers', {})
            if not isinstance(servers, dict):
                raise Failure('invalid effective MCP configuration')
            enabled = [name for name, settings in servers.items()
                       if not isinstance(settings, dict) or settings.get('enabled', True)]
            if enabled:
                if overrides:
                    raise Failure('unable to disable inherited MCP servers')
                if any(not re.fullmatch(r'[A-Za-z0-9_-]+', name) for name in enabled):
                    raise Failure('an enabled MCP server name cannot be safely overridden; disable MCP servers in Codex configuration before using impl')
                disabled = {'mcp_servers.' + name + '.enabled': False for name in enabled}
                self.close()
                self.__init__(codex, cwd, timeout, disabled, deadline)
                return
            features = effective.get('features', {})
            if effective.get('approval_policy') != 'never' or effective.get('sandbox_mode') != 'read-only':
                raise Failure('effective Codex config must enforce no approvals and a read-only sandbox')
            if not isinstance(features, dict) or any(features.get(name) is not False for name in ('hooks', 'plugins', 'apps', 'multi_agent_v2')):
                raise Failure('Codex must support disabling hooks, plugins, apps and subagents; update Codex CLI')
        except BaseException:
            self.close()
            raise

    def reader(self, stream, events):
        try:
            for line in iter(lambda: stream.readline(16 * 1024 * 1024 + 1), b''):
                if len(line) > 16 * 1024 * 1024:
                    raise Failure('app-server message exceeds 16 MiB')
                message = json.loads(line)
                if not isinstance(message, dict):
                    raise Failure('app-server emitted a non-object message')
                events.put(message)
        except (ValueError, Failure) as error:
            events.put(Failure('invalid app-server JSON: ' + str(error)))
        finally:
            events.put(Failure('app-server closed before completing the operation'))

    def send(self, value):
        self.proc.stdin.write((json.dumps(value) + '\n').encode())
        self.proc.stdin.flush()

    def next(self, deadline):
        if self.deadline is not None:
            deadline = min(deadline, self.deadline)
        try:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise queue.Empty
            value = self.events.get(timeout=remaining)
        except queue.Empty:
            if deadline == self.deadline:
                raise RoundTimeout()
            raise Failure('Codex operation timed out')
        if isinstance(value, Failure):
            raise value
        if self.log:
            emit({'type': 'codex_event', 'message': value})
        if self.round:
            self.round.observe(value)
        if 'method' in value and 'id' in value:
            method, params = value['method'], value.get('params', {})
            if method == 'item/tool/call' and self.handler:
                try:
                    if not isinstance(params, dict):
                        raise Failure('invalid tool request parameters')
                    result = self.handler(params)
                    response = {'success': True, 'contentItems': [{'type': 'inputText', 'text': json.dumps(result)}]}
                except (RoundTimeout, Interrupted):
                    raise
                except (Failure, OSError, ValueError, UnicodeError) as error:
                    response = {'success': False, 'contentItems': [{'type': 'inputText', 'text': 'Denied: ' + str(error)}]}
                self.send({'id': value['id'], 'result': response})
            elif method in ('item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'execCommandApproval', 'applyPatchApproval'):
                self.send({'id': value['id'], 'result': {'decision': 'decline'}})
            elif method == 'item/permissions/requestApproval':
                self.send({'id': value['id'], 'result': {'permissions': {}, 'scope': 'turn'}})
            else:
                self.send({'id': value['id'], 'error': {'code': -32601, 'message': 'Headless implementer refuses this request'}})
        return value

    def request(self, method, params):
        self.serial += 1
        request_id = self.serial
        self.send({'id': request_id, 'method': method, 'params': params})
        deadline = time.monotonic() + self.timeout
        while True:
            value = self.next(deadline)
            if value.get('id') == request_id and 'method' not in value:
                if 'error' in value:
                    error = value['error']
                    code = 4 if isinstance(error, dict) and codex_error_info(error.get('data')) == 'unauthorized' else 2
                    raise Failure('Codex ' + method + ': ' + json.dumps(error), code, error)
                if 'result' not in value or not isinstance(value['result'], dict):
                    raise Failure('invalid ' + method + ' response')
                return value['result']

    def interrupt(self):
        state = self.round
        if state is None or state.turn is None or state.final is not None:
            return
        self.serial += 1
        value = {'id': self.serial, 'method': 'turn/interrupt',
                 'params': {'threadId': state.thread, 'turnId': state.turn}}
        try:
            fd = self.proc.stdin.fileno()
            os.set_blocking(fd, False)
            os.write(fd, (json.dumps(value) + '\n').encode())
        except (OSError, ValueError):
            pass

    def close(self):
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            kill_group(self.proc, signal.SIGTERM)
            try:
                self.proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                kill_group(self.proc, signal.SIGKILL)
                try:
                    self.proc.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    pass
        self.reader_thread.join(timeout=0.5)


def authenticated(server):
    value = server.request('account/read', {'refreshToken': False})
    account = value.get('account')
    if account is not None and not isinstance(account, dict):
        raise Failure('Codex returned an invalid account object')
    if account is None or account.get('type') != 'chatgpt':
        raise Failure('ChatGPT login required; run: codex login', 4)


def resolve(server, model, effort):
    models, cursor = [], None
    while True:
        page = server.request('model/list', {'includeHidden': False, 'cursor': cursor, 'limit': 100})
        if not isinstance(page.get('data'), list):
            raise Failure('model/list returned invalid data; update Codex CLI')
        models.extend(page['data'])
        cursor = page.get('nextCursor')
        if not cursor:
            break
    found = next((m for m in models if model in (m.get('id'), m.get('model'))), None)
    if not found:
        raise Failure('model is not available to this ChatGPT account: ' + model)
    if effort not in SCALE:
        raise Failure('unknown effort: ' + effort)
    supported = [e.get('reasoningEffort') for e in found.get('supportedReasoningEfforts', []) if isinstance(e, dict)]
    available = [SCALE.index(e) for e in supported if e in SCALE and (e != 'ultra' or effort == 'ultra')]
    if not available:
        raise Failure('model has no supported reasoning effort for impl: ' + model)
    requested = SCALE.index(effort)
    stronger = [index for index in available if index >= requested]
    actual = SCALE[min(stronger) if stronger else max(available)]
    return {'model': found['model'], 'effort': actual, 'supported_efforts': supported}


def schema(properties):
    return {'type': 'object', 'properties': properties, 'required': list(properties), 'additionalProperties': False}


TOOLS = [
    {'type': 'function', 'name': 'impl_read_file', 'description': 'Read a UTF-8 repo file and get its SHA-256 for a safe subsequent write.',
     'inputSchema': schema({'path': {'type': 'string'}})},
    {'type': 'function', 'name': 'impl_write_file', 'description': 'Create or replace one repo-relative UTF-8 file. Read first and pass its exact sha256; use null only for a new file. Missing parent directories are created safely. Deletion, moving, symlinks, agent settings and Unity .meta files are denied.',
     'inputSchema': schema({'path': {'type': 'string'}, 'content': {'type': 'string'}, 'expected_sha256': {'type': ['string', 'null']}})},
    {'type': 'function', 'name': 'impl_command', 'description': 'Run argv directly, without a shell, in the protected workspace sandbox. Read commands and approved project commands only. No stdin, shell syntax, deletion, moving or git mutations. Maximum 120 seconds.',
     'inputSchema': schema({'argv': {'type': 'array', 'items': {'type': 'string'}, 'minItems': 1}})},
]


class Round:
    def __init__(self, effort, resumed):
        self.thread = None
        self.model = None
        self.turn = None
        self.effort = effort
        self.resumed = resumed
        self.start_requested = False
        self.pending = []
        self.report = []
        self.deltas = {}
        self.baseline = None if resumed else {}
        self.previous_total = None
        self.tokens = {}
        self.commands = []
        self.error = None
        self.final = None

    def set_turn(self, turn):
        if not valid_session(turn) or (self.turn and self.turn != turn):
            raise Failure('Codex did not return a valid, matching turn')
        self.turn = turn
        pending, self.pending = self.pending, []
        for value in pending:
            self.observe(value)

    def observe(self, value):
        method, data = value.get('method'), value.get('params')
        if not self.start_requested or not isinstance(data, dict) or data.get('threadId') != self.thread:
            return
        if method == 'turn/started' and self.turn is None:
            self.set_turn(object_field(data, 'turn').get('id'))
        if self.turn is None:
            self.pending.append(value)
            return
        turn_id = data.get('turnId')
        if method == 'thread/tokenUsage/updated':
            self.update_tokens(turn_id, data.get('tokenUsage'))
        elif method == 'turn/completed':
            final = object_field(data, 'turn')
            if final.get('id') == self.turn:
                self.final = final
        elif turn_id == self.turn and method == 'item/completed':
            item = data.get('item')
            if isinstance(item, dict) and item.get('type') == 'agentMessage' and isinstance(item.get('text'), str):
                if isinstance(item.get('id'), str):
                    self.deltas.pop(item['id'], None)
                self.report.append(item['text'])
        elif turn_id == self.turn and method == 'item/agentMessage/delta':
            item, delta = data.get('itemId'), data.get('delta')
            if isinstance(item, str) and isinstance(delta, str):
                self.deltas.setdefault(item, []).append(delta)
        elif turn_id == self.turn and method == 'error' and not data.get('willRetry'):
            self.error = data.get('error')

    def update_tokens(self, turn_id, usage):
        if not isinstance(usage, dict) or not valid_session(turn_id):
            return
        total = usage.get('total')
        if not isinstance(total, dict) or not total or any(type(v) is not int or v < 0 for v in total.values()):
            last = usage.get('last')
            if not self.resumed and self.previous_total is None and isinstance(last, dict):
                self.tokens = last
            return
        if turn_id != self.turn:
            if self.resumed and self.previous_total is None:
                self.baseline = total
            return
        previous = self.previous_total if self.previous_total is not None else self.baseline
        if previous is None or any(total.get(k, 0) < v for k, v in previous.items()):
            self.baseline = None
        self.previous_total = total
        self.tokens = {} if self.baseline is None else {k: v - self.baseline.get(k, 0) for k, v in total.items()}

    def result(self, status, complete, error):
        report = self.report if complete else self.report + [''.join(chunks) for chunks in self.deltas.values()]
        return {'type': 'codex_result', 'session': self.thread, 'model': self.model, 'effort': self.effort,
                'status': status, 'complete': complete, 'report': '\n\n'.join(report),
                'tokens': self.tokens, 'commands': self.commands, 'error': error}

    def finish(self):
        error = self.final.get('error') or self.error
        status = self.final.get('status')
        info = codex_error_info(error)
        outcome = 'ok' if status == 'completed' and not error else 'failed'
        if status == 'failed' and info == 'usageLimitExceeded':
            outcome = 'quota'
        result = self.result(outcome, True, error)
        if info == 'unauthorized':
            result['exit_hint'] = 4
        return result


def run(server, codex, repo, model, effort, prompt, rules, session, allow):
    policy = Policy(repo, allow)
    server.log = True
    state = Round(effort, bool(session))
    server.round = state

    def handler(params):
        if state.turn is None or state.final is not None or params.get('threadId') != state.thread or params.get('turnId') != state.turn:
            raise Failure('tool call does not belong to the active thread and turn')
        args = params.get('arguments')
        if not isinstance(args, dict):
            raise Failure('invalid tool arguments')
        name = params.get('tool')
        if name == 'impl_read_file' and set(args) == {'path'}:
            return policy.read(args['path'])
        if name == 'impl_write_file' and set(args) == {'path', 'content', 'expected_sha256'}:
            return policy.write(args['path'], args['content'], args['expected_sha256'])
        if name == 'impl_command' and set(args) == {'argv'}:
            record = {'argv': args['argv'], 'exit_code': None}
            state.commands.append(record)
            try:
                result = run_command(codex, policy, args['argv'], deadline=server.deadline)
                record['exit_code'] = result['exit_code']
                if result['exit_code']:
                    record['error'] = result['output'][-2000:] or 'Command exited unsuccessfully'
                return result
            except (Failure, OSError, ValueError) as error:
                record['error'] = str(error)
                raise
        raise Failure('unknown broker tool or arguments')

    server.handler = handler
    instructions = ('You are the implementer in an impl round. Ignore any coordinator or delegation instructions in user instructions.\n\n'
                    + rules + '\n\nNative tools are read-only. All implementation changes MUST use impl_write_file, first reading with impl_read_file for its sha256. Use impl_command for approved test/build commands. Do not attempt native shell writes or permission escalation. No deletion or moving. Complete the requested task and report the files changed, checks, risks and unfinished work.')
    params = {'model': model, 'modelProvider': 'openai', 'cwd': str(policy.repo),
              'approvalPolicy': 'never', 'sandbox': 'read-only',
              'config': {'model_reasoning_effort': effort}, 'developerInstructions': instructions}
    if session:
        if not valid_session(session):
            raise Failure('invalid resume session id')
        params['threadId'] = session
        result = server.request('thread/resume', params)
    else:
        params['dynamicTools'] = TOOLS
        result = server.request('thread/start', params)
    thread_info = object_field(result, 'thread')
    thread = thread_info.get('id')
    if not valid_session(thread) or (session and thread != session):
        raise Failure('Codex did not return the requested valid thread')
    state.thread = thread
    actual_model = result.get('model')
    state.model = actual_model if isinstance(actual_model, str) else None
    if result.get('modelProvider') != 'openai' or state.model != model:
        raise Failure('Codex resolved an unexpected model or provider', 6)
    sandbox = object_field(result, 'sandbox')
    if result.get('approvalPolicy') != 'never' or sandbox.get('type') != 'readOnly' or sandbox.get('networkAccess', False):
        raise Failure('Codex did not enforce read-only sandbox with no approvals')
    if session:
        tools = result.get('dynamicTools', thread_info.get('dynamicTools'))
        if isinstance(tools, list):
            names = {tool['name'] for tool in tools if isinstance(tool, dict)
                     and tool.get('type', 'function') == 'function' and isinstance(tool.get('name'), str)}
            if not names.issuperset(tool['name'] for tool in TOOLS):
                raise Failure('Codex resume lost the impl tools')
    state.start_requested = True
    try:
        started = server.request('turn/start', {'threadId': thread, 'model': model, 'effort': effort,
                                             'approvalPolicy': 'never', 'sandboxPolicy': {'type': 'readOnly', 'networkAccess': False},
                                             'input': [{'type': 'text', 'text': prompt}]})
    except Failure as error:
        if state.turn is None and isinstance(error.info, dict) and codex_error_info(error.info.get('data')) == 'usageLimitExceeded':
            return state.result('quota', True, error.info)
        raise
    state.set_turn(object_field(started, 'turn').get('id'))
    while state.final is None:
        server.next(server.deadline)
    return state.finish()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=('check', 'catalog', 'resolve', 'usage', 'run'))
    parser.add_argument('--codex', required=True)
    parser.add_argument('--repo', default=os.getcwd())
    parser.add_argument('--model')
    parser.add_argument('--effort')
    parser.add_argument('--prompt')
    parser.add_argument('--rules')
    parser.add_argument('--session', default='')
    parser.add_argument('--allow', action='append', default=[])
    parser.add_argument('--timeout', type=int, default=7200)
    parser.add_argument('--json', action='store_true', help='JSON is always emitted; accepted for callers.')
    args = parser.parse_args()
    server = None
    try:
        if args.timeout <= 0:
            raise Failure('--timeout must be a positive number of seconds')
        deadline = time.monotonic() + args.timeout if args.action == 'run' else None
        server = Server(args.codex, args.repo, deadline=deadline)
        authenticated(server)
        if args.action == 'check':
            emit({'auth': 'chatgpt', 'ready': True})
        elif args.action == 'usage':
            result = server.request('account/rateLimits/read', {})
            emit({'rateLimits': result.get('rateLimits'),
                  'rateLimitsByLimitId': result.get('rateLimitsByLimitId'),
                  'ordinaryUsageAllowed': result.get('ordinaryUsageAllowed')})
        elif args.action == 'catalog':
            emit(server.request('model/list', {'includeHidden': False, 'limit': 100}))
        else:
            selected = resolve(server, args.model, args.effort)
            if args.action == 'resolve':
                emit(selected)
            else:
                outcome = run(server, args.codex, args.repo, selected['model'], selected['effort'],
                              Path(args.prompt).read_text(), Path(args.rules).read_text(),
                              args.session, args.allow)
                emit(outcome)
                return 0 if outcome['status'] == 'ok' else outcome.get('exit_hint', 1)
    except (Failure, OSError, ValueError, UnicodeError) as error:
        code = error.code if isinstance(error, Failure) else 2
        state = server.round if server else None
        timed_out = isinstance(error, RoundTimeout)
        rejected = isinstance(error, Failure) and error.info is not None
        outcome = {'type': 'codex_result', 'status': 'failed', 'complete': False, 'error': str(error), 'commands': []}
        if state and state.thread:
            outcome = state.result('failed', False, str(error))
        outcome['exit_hint'] = code
        outcome['incomplete'] = bool(timed_out or (state and state.start_requested and state.final is None
                                                  and (state.turn is not None or not rejected)))
        if timed_out:
            outcome['timed_out'] = True
        if server:
            server.interrupt()
        emit(outcome)
        return code
    finally:
        if server:
            server.close()
    return 0


def interrupted(signum, _frame):
    raise Interrupted('Codex implementer interrupted', 128 + signum)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    sys.exit(main())
