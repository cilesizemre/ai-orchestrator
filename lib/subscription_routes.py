"""Account-aware route wire and trusted desktop subscription settings."""

import json
import os
from pathlib import Path
import re
import stat
import sys
from dataclasses import dataclass, field
from typing import Dict, Optional, Tuple


BACKENDS = {'opencode', 'agy', 'deepseek', 'codex'}
EFFORTS = {'low', 'medium', 'high', 'xhigh', 'max'}
CONFIG_BACKENDS = {'deepseek'}
SUBSCRIPTION_ID = re.compile(r'[a-z0-9-]{1,64}')
ENV_KEY = re.compile(r'[A-Za-z_][A-Za-z0-9_]*')
RESERVED_ENV_KEYS = {'PATH', 'HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'ELECTRON_RUN_AS_NODE'}
NAME_CONTROL_CHAR = re.compile(r'[\x00-\x1f\x7f]')


class SubscriptionRouteError(Exception):
    """An actionable message that must not include private settings values."""


def invalid_json_constant(_value):
    raise ValueError('invalid JSON number')


@dataclass(frozen=True)
class SubscriptionAccount:
    backend: str
    subscription_id: str
    name: str
    models: Optional[Tuple[str, ...]]
    config_dir: Optional[str] = field(repr=False)
    keychain_service: Optional[str] = field(repr=False)
    pre_launch_command: Optional[str] = field(repr=False)
    env: Dict[str, str] = field(repr=False)


def parse_target(target):
    backend, marker, subscription_id = target.partition('@')
    if backend not in BACKENDS or (marker and not SUBSCRIPTION_ID.fullmatch(subscription_id)):
        raise SubscriptionRouteError('invalid route target (use backend or backend@subscription-id)')
    return backend, subscription_id if marker else None


def validate_routes(value):
    if (not isinstance(value, dict) or set(value) != {'schema', 'routes'}
            or type(value['schema']) is not int or value['schema'] != 1
            or not isinstance(value['routes'], list)):
        raise SubscriptionRouteError('invalid AI_IMPL_ROUTES_JSON contract')

    seen, routes = {}, []
    for route in value['routes']:
        if not isinstance(route, dict) or set(route) != {'backend', 'subscriptionId', 'maxEffort', 'allowFixed'}:
            raise SubscriptionRouteError('invalid implementer route fields')
        backend, subscription_id, effort, fixed = (
            route['backend'], route['subscriptionId'], route['maxEffort'], route['allowFixed'],
        )
        if (not isinstance(backend, str) or backend not in BACKENDS
                or (subscription_id is not None and (not isinstance(subscription_id, str)
                    or not SUBSCRIPTION_ID.fullmatch(subscription_id)))
                or (effort is not None and (not isinstance(effort, str) or effort not in EFFORTS))
                or not isinstance(fixed, bool) or (fixed and effort is None)):
            raise SubscriptionRouteError('invalid implementer route values')

        ids = seen.setdefault(backend, set())
        if subscription_id in ids:
            raise SubscriptionRouteError(f'duplicate implementer route for {backend}')
        if (subscription_id is None and ids) or None in ids:
            raise SubscriptionRouteError(f'cannot mix bare and named implementer routes for {backend}')
        ids.add(subscription_id)
        routes.append({'backend': backend, 'subscriptionId': subscription_id,
                       'maxEffort': effort, 'allowFixed': fixed})
    return {'schema': 1, 'routes': routes}


def build_routes(entries):
    routes = []
    for entry in entries:
        target, colon, cap = entry.partition(':')
        backend, subscription_id = parse_target(target)
        fixed = bool(colon and cap.endswith('+fixed'))
        effort = cap.removesuffix('+fixed') if colon else None
        routes.append({'backend': backend, 'subscriptionId': subscription_id,
                       'maxEffort': effort, 'allowFixed': fixed})
    return validate_routes({'schema': 1, 'routes': routes})


def lookup_route(value, target):
    backend, subscription_id = parse_target(target)
    for index, route in enumerate(validate_routes(value)['routes']):
        if route['backend'] == backend and route['subscriptionId'] == subscription_id:
            return dict(route, index=index)
    raise SubscriptionRouteError('implementer route is not in the configured chain')


def settings_path(environ):
    directory = environ.get('AI_ORCHESTRATOR_DATA_DIR')
    if not directory:
        home = Path(environ.get('HOME') or Path.home())
        directory = home / 'Library' / 'Application Support' / 'ai-orchestrator'
    settings_dir = Path(directory)
    if not settings_dir.is_absolute() or '..' in settings_dir.parts:
        raise SubscriptionRouteError('subscription settings directory must be an absolute path without parent segments')
    return settings_dir / 'settings.json'


def entry_exists(directory, name):
    try:
        os.stat(name, dir_fd=directory, follow_symlinks=False)
        return True
    except FileNotFoundError:
        return False


def reject_git_directory(directory):
    # .git can be a file in linked worktrees and submodules. Bare repos have no .git marker.
    if entry_exists(directory, '.git') or all(entry_exists(directory, name) for name in ('HEAD', 'objects', 'refs')):
        raise SubscriptionRouteError('subscription settings must be outside any Git repository')


def load_settings(file):
    # Open each path component by descriptor so the ownership check covers the file we read.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        directory = os.open(file.anchor, flags)
        try:
            for part in file.parts[1:-1]:
                reject_git_directory(directory)
                child = os.open(part, flags, dir_fd=directory)
                os.close(directory)
                directory = child
            reject_git_directory(directory)
            fd = os.open(file.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        finally:
            os.close(directory)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
                raise SubscriptionRouteError('subscription settings must be a private regular file owned by the current user')
            with os.fdopen(fd, 'r', encoding='utf-8', closefd=False) as readable:
                return json.load(readable, parse_constant=invalid_json_constant)
        finally:
            os.close(fd)
    except FileNotFoundError:
        raise SubscriptionRouteError('subscription settings not found (configure the account in desktop Settings)') from None
    except (OSError, UnicodeError, ValueError, RecursionError):
        raise SubscriptionRouteError('cannot read subscription settings (check the JSON, ownership and path for symlinks)') from None


def within_length(value, limit):
    return len(value.encode('utf-16-le', errors='surrogatepass')) <= 2 * limit


def optional_line(value, limit):
    return value is None or (isinstance(value, str) and bool(value.strip())
                             and not any(c in value for c in '\x00\r\n') and within_length(value, limit))


def valid_models(models):
    return models is None or (isinstance(models, list) and bool(models)
                              and all(isinstance(model, str) and model for model in models)
                              and len(set(models)) == len(models))


def valid_env(env):
    return (isinstance(env, dict) and len(env) <= 50
            and all(ENV_KEY.fullmatch(key) and key not in RESERVED_ENV_KEYS and not key.startswith('AI_')
                    and isinstance(value, str) and '\x00' not in value and within_length(value, 8192)
                    for key, value in env.items()))


def read_account(backend, subscription_id, environ=None):
    """Return private settings from the desktop account selected by a trusted caller."""
    if backend not in BACKENDS or not isinstance(subscription_id, str) or not SUBSCRIPTION_ID.fullmatch(subscription_id):
        raise SubscriptionRouteError('invalid named subscription reference')
    data = load_settings(settings_path(os.environ if environ is None else environ))
    if not isinstance(data, dict) or not isinstance(data.get('subscriptions'), list):
        raise SubscriptionRouteError('subscription settings do not contain a subscriptions array')
    matches = [item for item in data['subscriptions'] if isinstance(item, dict) and item.get('id') == subscription_id]
    if not matches:
        raise SubscriptionRouteError(f'subscription {subscription_id} was not found')
    if len(matches) != 1:
        raise SubscriptionRouteError(f'subscription {subscription_id} is defined more than once')
    item = matches[0]
    if item.get('backend') != backend:
        raise SubscriptionRouteError(f'subscription {subscription_id} does not belong to {backend}')
    if item.get('enabled') is False:
        raise SubscriptionRouteError(f'subscription {subscription_id} is disabled')

    name, models, env = item.get('name'), item.get('models'), item.get('env')
    config_dir = item.get('configDir')
    service = item.get('keychainService')
    pre_launch = item.get('preLaunchCommand')
    if (item.get('enabled') is not True
            or not {'models', 'configDir', 'preLaunchCommand'} <= item.keys()
            or not isinstance(item.get('isDefault'), bool) or not isinstance(item.get('showQuota'), bool)
            or not isinstance(name, str) or not name.strip() or not within_length(name.strip(), 60)
            or NAME_CONTROL_CHAR.search(name.strip())
            or not valid_models(models)
            or not optional_line(config_dir, 1024)
            or (config_dir is not None and (backend not in CONFIG_BACKENDS or not config_dir.startswith(('/', '~/'))))
            or not optional_line(service, 255)
            or (service is not None and (backend not in CONFIG_BACKENDS or NAME_CONTROL_CHAR.search(service)))
            or not optional_line(pre_launch, 2000)
            or not valid_env(env)):
        raise SubscriptionRouteError(f'subscription {subscription_id} has invalid settings')

    return SubscriptionAccount(backend, subscription_id, name.strip(), tuple(models) if models else None,
                               config_dir, service, pre_launch.strip() if pre_launch else None, env)


def main(args):
    if args[:1] == ['build']:
        return build_routes(args[1:])
    if args == ['validate']:
        return validate_routes(json.load(sys.stdin))
    if args[:1] == ['lookup'] and len(args) == 2:
        return lookup_route(json.load(sys.stdin), args[1])
    if len(args) == 3 and args[0] in ('account', 'account-settings'):
        account = read_account(args[1], args[2])
        public = {'backend': account.backend, 'subscriptionId': account.subscription_id,
                  'name': account.name, 'models': account.models}
        if args[0] == 'account':
            return public
        if sys.stdout.isatty():
            raise SubscriptionRouteError('private account settings require a captured output pipe')
        return dict(public, configDir=account.config_dir, keychainService=account.keychain_service,
                    preLaunchCommand=account.pre_launch_command, env=account.env)
    raise SubscriptionRouteError('invalid subscription route command')


if __name__ == '__main__':
    try:
        print(json.dumps(main(sys.argv[1:]), separators=(',', ':')))
    except SubscriptionRouteError as error:
        print(f'subscriptions: {error}', file=sys.stderr)
        sys.exit(2)
    except (ValueError, RecursionError):
        print('subscriptions: invalid route JSON', file=sys.stderr)
        sys.exit(2)
