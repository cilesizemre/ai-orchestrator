"""Run the DeepSeek adapter with one validated Keychain-backed account."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

# The shell runs this helper with -I. Import only from this trusted directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from redacted_subprocess import run_redacted
from subscription_account import SubscriptionRouteError, account_env, account_secrets, snapshot_account


CODE_MODE = 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'


class AccountError(Exception):
    def __init__(self, problem, exit_code):
        self.problem = problem
        self.exit_code = exit_code


def account_context(subscription_id, settings):
    if settings['backend'] != 'deepseek' or settings['subscriptionId'] != subscription_id:
        raise AccountError('invalid_profile', 2)

    configured_dir = settings['configDir']
    if configured_dir is not None:
        profile = Path(configured_dir).expanduser()
    elif subscription_id == 'deepseek':
        profile = Path.home() / '.claude-deepseek'
    else:
        profile = Path.home() / '.claude-impl-accounts' / 'deepseek' / subscription_id
    profile = profile.resolve()
    if profile == (Path.home() / '.claude').resolve() or (profile.exists() and not profile.is_dir()):
        raise AccountError('invalid_profile', 2)
    credentials = profile / '.credentials.json'
    if credentials.is_symlink() or credentials.exists():
        raise AccountError('invalid_profile', 2)
    config_dir = str(profile)
    service = settings['keychainService']
    if service is None:
        if subscription_id != 'deepseek':
            raise AccountError('keychain_required', 4)
        service = 'deepseek-api-key'

    # Keep the existing identity format so saved DeepSeek stages still bind to the same account.
    identity = json.dumps(['deepseek', subscription_id, config_dir, service], separators=(',', ':'))
    context_key = hashlib.sha256(identity.encode()).hexdigest()
    return config_dir, service, context_key


def child_env(settings, config_dir):
    env = dict(os.environ)
    overrides, _ = account_env(snapshot_account(settings, 'deepseek'))
    env.update(overrides)
    env['CLAUDE_CONFIG_DIR'] = config_dir
    env[CODE_MODE] = '1' if settings['env'].get(CODE_MODE) == '1' else '0'
    return env, overrides


def keychain_token(service, env):
    result = subprocess.run(
        ['security', 'find-generic-password', '-a', env['USER'], '-s', service, '-w'],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env=os.environ, timeout=10, check=False,
    )
    token = result.stdout.rstrip(b'\r\n')
    if result.returncode != 0 or not token or any(ch in token for ch in (b'\r', b'\n', b'\x00')):
        raise AccountError('credentials_missing', 4)
    return token.decode()


def main(args):
    action, subscription_id, executable, expected_context, *command_args = args
    with os.fdopen(3, 'rb') as source:
        settings = json.load(source)
    config_dir, service, context_key = account_context(subscription_id, settings)
    if action == 'bind':
        print(json.dumps({'configDir': config_dir, 'contextKey': context_key}))
        return 0
    if not expected_context or expected_context != context_key:
        raise AccountError('invalid_profile', 2)

    env, overrides = child_env(settings, config_dir)
    token = keychain_token(service, env)
    env['ANTHROPIC_API_KEY'] = token

    if action == 'check':
        return 0
    if action == 'run':
        return run_redacted([executable, *command_args], env, account_secrets(overrides) | {token}, json_stdout=True)
    raise AccountError('invalid_profile', 2)


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except AccountError as error:
        output = sys.stdout if sys.argv[1:2] == ['bind'] else sys.stderr
        print(error.problem, file=output)
        sys.exit(error.exit_code)
    except (KeyError, ValueError, OSError, RuntimeError, subprocess.SubprocessError, SubscriptionRouteError):
        print('invalid_profile', file=sys.stderr)
        sys.exit(2)
