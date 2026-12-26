"""Launch a native coordinator with one trusted desktop subscription."""

import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys

# -I protects the launch from checkout imports and PYTHONPATH.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from subscription_routes import SubscriptionRouteError, read_account


OUTER_PROVIDER_ENV = {
    'CLAUDECODE', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'OPENAI_ORG_ID',
    'OPENAI_PROJECT_ID', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
    'GOOGLE_GENAI_API_KEY', 'DEEPSEEK_API_KEY', 'OPENCODE_API_KEY',
}
CODEX_MANAGED_ENV = {
    'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE',
    'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID', 'CODEX_CONFIG', 'CODEX_PATH', 'MODEL_PROVIDER',
    'DEFAULT_AUTH_REQUEST',
}


def child_env(account):
    env = {key: value for key, value in os.environ.items()
           if key not in OUTER_PROVIDER_ENV and not key.startswith('CLAUDE_CODE_')}
    env.update((key, value) for key, value in account.env.items()
               if not key.startswith('CLAUDE_CODE_OAUTH_'))
    if account.backend == 'codex':
        for key in CODEX_MANAGED_ENV:
            env.pop(key, None)
        env['CODEX_HOME'] = os.path.expanduser(env.get('CODEX_HOME', '~/.codex'))
    bin_dir = str(Path(__file__).resolve().parent.parent / 'bin')
    env['PATH'] = bin_dir + os.pathsep + env.get('PATH', os.defpath)
    return env


def pre_launch(account, env):
    if account.pre_launch_command is None:
        return
    problem = f'pre-launch command for {account.backend}@{account.subscription_id} failed'
    try:
        with subprocess.Popen(['/bin/sh', '-s'], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, env=env, start_new_session=True) as process:
            try:
                process.communicate(os.fsencode(account.pre_launch_command + '\n'), timeout=30)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()
                raise SubscriptionRouteError(problem + ' (timed out after 30s)') from None
            if process.returncode != 0:
                raise SubscriptionRouteError(problem + f' (exit {process.returncode})')
    except OSError:
        raise SubscriptionRouteError(problem) from None


def codex_logged_in(binary, env):
    try:
        status = subprocess.run([binary, 'login', 'status'], env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, timeout=10, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return status.returncode == 0 and b'logged in using chatgpt' in status.stdout.lower()


def agy_logged_in(binary, env):
    try:
        result = subprocess.run(
            [binary, '-p', '/usage', '--output-format', 'json', '--print-timeout', '15s'],
            env=env,
            cwd=os.path.expanduser('~'),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=20,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return 'unknown'
    combined = (result.stdout + b'\n' + result.stderr).lower()
    if b'authentication required' in combined:
        return 'missing'
    import json
    try:
        parsed = json.loads(result.stdout.decode('utf-8', errors='replace'))
    except ValueError:
        return 'unknown'
    if isinstance(parsed, dict) and parsed.get('status') == 'SUCCESS':
        return 'ok'
    return 'unknown'


def check_account(backend, subscription_id, model, binary):
    if backend not in ('agy', 'codex'):
        raise SubscriptionRouteError('coordinator backend is unavailable')
    account = read_account(backend, subscription_id)
    if account.models is not None and model not in account.models:
        raise SubscriptionRouteError(f'model {model} is not allowed for {backend}@{subscription_id}')
    print(f'account: {account.name} ({account.subscription_id})')
    env = child_env(account)
    resolved = binary if os.path.sep in binary else shutil.which(binary, path=env.get('PATH'))
    if not resolved or not os.path.isfile(resolved) or not os.access(resolved, os.X_OK):
        print(f'{backend}: missing ({binary})')
        print('readiness: not ready (exit 2)')
        return 2
    print(f'{backend}: {resolved}')
    if account.pre_launch_command is not None:
        print('pre-launch: configured; check does not run it')
    if backend == 'codex':
        if not codex_logged_in(resolved, env):
            print(f'auth: missing (Codex account {subscription_id} requires a ChatGPT login)')
            print('readiness: not ready: credentials missing (exit 4)')
            return 4
        print('auth: ok')
    else:
        auth = agy_logged_in(resolved, env)
        if auth == 'missing':
            print('auth: missing (run agy once interactively)')
            print('readiness: not ready: credentials missing (exit 4)')
            return 4
        if auth == 'ok':
            print('auth: ok')
        else:
            print('auth: unknown (cannot read agy /usage; auth not confirmed)')
    print('readiness: ready')
    return 0


def main(args):
    if args and args[0] == '--check':
        if len(args) != 5:
            raise SubscriptionRouteError('invalid coordinator check arguments')
        return check_account(args[1], args[2], args[3], args[4])
    backend, subscription_id, model, *command = args
    if backend not in ('agy', 'codex'):
        raise SubscriptionRouteError('coordinator backend is unavailable')
    account = read_account(backend, subscription_id)
    if account.models is not None and model not in account.models:
        raise SubscriptionRouteError(f'model {model} is not allowed for {backend}@{subscription_id}')
    env = child_env(account)
    pre_launch(account, env)
    if backend == 'codex' and not codex_logged_in(command[0], env):
        print(f'ai: Codex account {subscription_id} requires a ChatGPT login.', file=sys.stderr)
        return 4
    try:
        os.execvpe(command[0], command, env)
    except OSError:
        raise SubscriptionRouteError(f'could not launch {backend}@{subscription_id}') from None


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except (SubscriptionRouteError, ValueError, KeyError) as error:
        summary = str(error) if isinstance(error, SubscriptionRouteError) else 'invalid coordinator settings'
        print(f'ai: {summary}', file=sys.stderr)
        sys.exit(2)
