import json
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(1, str(Path(__file__).resolve().parent.parent.parent / 'lib'))
from redacted_subprocess import run_redacted
from subscription_launch import CODEX_MANAGED_ENV, OUTER_PROVIDER_ENV, child_env, pre_launch
from subscription_routes import (ENV_KEY, SUBSCRIPTION_ID, SubscriptionAccount, SubscriptionRouteError,
                                 optional_line, valid_env)


ACCOUNT_KEYS_ENV = 'AI_IMPL_ACCOUNT_ENV'
DIRECTORY_ENV = 'SUBSCRIPTION_ACCOUNT_DIRECTORY'
SHARED_MANAGED_KEYS = frozenset({
    'HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'LANG', 'TERM', 'TMPDIR',
    'BASH_ENV', 'ENV', 'BASHOPTS', 'SHELLOPTS', 'CDPATH', 'ZDOTDIR', 'IFS',
}) | OUTER_PROVIDER_ENV
SHARED_MANAGED_PREFIXES = (
    'AI_', 'GIT_', 'DYLD_', 'LD_', 'NODE_', 'NPM_CONFIG_', 'PYTHON', 'XDG_', 'CLAUDE_CODE_OAUTH_',
)
BACKEND_MANAGED = {
    'codex': (CODEX_MANAGED_ENV, ('CODEX_',)),
    'opencode': (frozenset(), ('OPENCODE_', 'BUN_')),
    'agy': (frozenset(), ('GEMINI_', 'GOOGLE_', 'ANTIGRAVITY_', 'AGY_')),
    'deepseek': (frozenset({'DISABLE_AUTOUPDATER', 'DISABLE_BYPASS_PERMISSIONS_MODE', 'API_TIMEOUT_MS'}),
                 ('ANTHROPIC_', 'CLAUDE_')),
}
SHARED_PASSTHROUGH = frozenset({'NODE_EXTRA_CA_CERTS'})
BACKEND_PASSTHROUGH = {'deepseek': frozenset({'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'})}
SECRET_KEY = re.compile(r'token|secret|password|passwd|apikey|api_key|(^|_)(auth|key)(_|$)', re.IGNORECASE)
SECRET_LENGTH = 8
PUBLIC_VALUES = ('', 'true', 'false', 'null')


def snapshot_account(settings, backend):
    if (not isinstance(settings, dict) or backend not in BACKEND_MANAGED or settings.get('backend') != backend
            or not isinstance(settings.get('subscriptionId'), str)
            or not SUBSCRIPTION_ID.fullmatch(settings['subscriptionId'])
            or not optional_line(settings.get('preLaunchCommand'), 2000)
            or not valid_env(settings.get('env'))):
        raise SubscriptionRouteError('invalid subscription snapshot')
    models = settings.get('models')
    return SubscriptionAccount(backend, settings['subscriptionId'], settings.get('name'),
                               tuple(models) if models else None, settings.get('configDir'),
                               settings.get('keychainService'), settings.get('preLaunchCommand'), settings['env'])


def read_snapshot(backend):
    with os.fdopen(3, 'r', encoding='utf-8') as source:
        return snapshot_account(json.load(source), backend)


def managed(backend, key):
    keys, prefixes = BACKEND_MANAGED[backend]
    if key in SHARED_PASSTHROUGH or key in BACKEND_PASSTHROUGH.get(backend, ()):
        return False
    return key in SHARED_MANAGED_KEYS or key in keys or key.startswith(SHARED_MANAGED_PREFIXES + prefixes)


def account_env(account):
    allowed = {key: value for key, value in account.env.items() if not managed(account.backend, key)}
    return allowed, sorted(set(account.env) - set(allowed))


def account_secrets(env):
    private = set()
    for key, value in env.items():
        if value.lower() in PUBLIC_VALUES or not (SECRET_KEY.search(key) or len(value) >= SECRET_LENGTH):
            continue
        private.add(value)
        private.update(line for line in value.splitlines() if len(line) >= SECRET_LENGTH)
    return private


def bound_directory(args):
    path = os.environ.pop(DIRECTORY_ENV, '')
    if not args:
        return {}
    if len(args) != 1 or not ENV_KEY.fullmatch(args[0]) or not path.startswith('/'):
        raise SubscriptionRouteError('invalid subscription directory')
    return {args[0]: path}


def prepare(account, mode, directory):
    _, dropped = account_env(account)
    dropped = [key for key in dropped if key not in directory]
    if dropped:
        print('account env: not passed to the implementer: ' + ', '.join(dropped))
    if account.pre_launch_command is None:
        return 0
    if mode != 'run':
        print('pre-launch: configured; check and dry runs do not run it')
        return 0
    env = child_env(account)
    env.update(directory)
    pre_launch(account, env)
    print('pre-launch: ok')
    return 0


def run(account, command):
    allowed, _ = account_env(account)
    env = dict(os.environ)
    env.update(allowed)
    env[ACCOUNT_KEYS_ENV] = ','.join(sorted(allowed))
    return run_redacted(command, env, account_secrets(allowed), json_stdout=True)


def main(args):
    if len(args) < 3:
        raise SubscriptionRouteError('invalid implementer account command')
    action, backend, *rest = args
    if action == 'prepare' and rest[0] in ('check', 'run'):
        directory = bound_directory(rest[1:])
        return prepare(read_snapshot(backend), rest[0], directory)
    if action == 'run':
        return run(read_snapshot(backend), rest)
    raise SubscriptionRouteError('invalid implementer account command')


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except SubscriptionRouteError as error:
        print(error, file=sys.stderr)
        sys.exit(2)
    except (KeyError, ValueError, OSError):
        print('cannot apply the selected subscription to the implementer', file=sys.stderr)
        sys.exit(2)
