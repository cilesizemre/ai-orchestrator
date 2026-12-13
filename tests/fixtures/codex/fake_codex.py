#!/usr/bin/env python3
import json
import os
from pathlib import Path
import subprocess
import sys

if sys.argv[1] == 'sandbox':
    args = sys.argv[sys.argv.index('--') + 1:]
    os.execv(args[0], args)

scenario_file = Path.cwd() / 'scenario.json'
scenario = json.loads(scenario_file.read_text()) if scenario_file.exists() else {}
if scenario.get('git_probe'):
    probe = Path.cwd() / 'git-probe'
    probe.mkdir(exist_ok=True)
    (probe / 'argv.json').write_text(json.dumps(sys.argv[1:]))
    (probe / 'env').write_text(''.join(f'{k}={v}\n' for k, v in os.environ.items()))
    for name, key in (('git-hooks', 'core.hooksPath'), ('git-fsmonitor', 'core.fsmonitor')):
        found = subprocess.run(['git', 'config', '--get', key], stdout=subprocess.PIPE, text=True)
        (probe / name).write_text(found.stdout)
thread, turn = 'thread-test', 'turn-test'
config = {'approval_policy': 'never', 'sandbox_mode': 'read-only',
          'features': {'hooks': False, 'plugins': False, 'apps': False, 'multi_agent_v2': False},
          'mcp_servers': {}, 'private_probe': 'do-not-copy-config-secret'}
if scenario.get('mcp'):
    config['mcp_servers']['untrusted'] = {'enabled': not any('mcp_servers.untrusted.enabled=false' == x for x in sys.argv)}

def send(value):
    print(json.dumps(value), flush=True)

def tokens(turn_id, first=False):
    last = {'inputTokens': 10, 'cachedInputTokens': 2, 'cacheWriteInputTokens': 1,
            'outputTokens': 4, 'reasoningOutputTokens': 3, 'totalTokens': 14}
    total = {key: value * (1 if first else 3) + baseline.get(key, 0) for key, value in last.items()}
    send({'method': 'thread/tokenUsage/updated', 'params': {'threadId': thread, 'turnId': turn_id,
          'tokenUsage': {'last': last, **({} if scenario.get('legacy_tokens') else {'total': total})}}})

baseline = {}

def complete():
    if scenario.get('partial'):
        sys.exit(0)
    status = scenario.get('status', 'completed')
    error = {'codexErrorInfo': 'usageLimitExceeded', 'message': 'usage unavailable'} if status == 'quota' else None
    error = scenario.get('error', error)
    tokens(turn, first=True)
    if not scenario.get('silent'):
        send({'method': 'item/completed', 'params': {'threadId': thread, 'turnId': turn,
              'item': {'type': 'agentMessage', 'text': scenario.get('report', 'implemented')}}})
    if scenario.get('wait') or scenario.get('early_wait'):
        Path('server-pid').write_text(str(os.getpid()))
        return
    if scenario.get('truncate'):
        print('{"method": "turn/completed", "params": {"threadId": "' + thread, flush=True)
        sys.exit(0)
    if scenario.get('partial_delta'):
        send({'method': 'item/agentMessage/delta', 'params': {'threadId': thread, 'turnId': turn,
              'itemId': 'partial-report', 'delta': 'unfinished'}})
        send({'method': 'turn/completed', 'params': {'threadId': thread, 'turn': None}})
        return
    tokens(turn)
    send({'method': 'turn/completed', 'params': {'threadId': thread,
          'turn': {'id': turn, 'status': 'failed' if status == 'quota' else status, 'error': error}}})

for line in sys.stdin:
    message = json.loads(line)
    method = message.get('method')
    if method is None:
        if message.get('id') == 700:
            Path('tool-response.json').write_text(json.dumps(message))
            complete()
        continue
    if 'id' not in message:
        continue
    request_id = message['id']
    params = message.get('params', {})
    if method == 'initialize':
        result = {'userAgent': 'codex/0.172.0'}
    elif method == 'config/read':
        result = {'config': config}
    elif method == 'account/read':
        if scenario.get('check_error'):
            sys.exit(0)
        result = {'account': {'type': scenario.get('auth', 'chatgpt')}}
    elif method == 'account/rateLimits/read':
        result = {'ordinaryUsageAllowed': False, 'rateLimits': {'primary': {'usedPercent': 100, 'resetsAt': 1800000000}, 'secondary': {'usedPercent': 15, 'resetsAt': 1800000200}, 'credits': {'hasCredits': True}}, 'rateLimitResetCredits': 'never expose'}
        result.update(scenario.get('rateLimitsResponse', {}))
    elif method == 'model/list':
        result = {'data': [{'id': 'gpt-test', 'model': 'gpt-test', 'supportedReasoningEfforts': [{'reasoningEffort': e} for e in scenario.get('efforts', ['low', 'high', 'xhigh', 'ultra'])]}], 'nextCursor': None}
    elif method in ('thread/start', 'thread/resume'):
        Path('thread-request.json').write_text(json.dumps(params))
        if scenario.get('edit'):
            Path(scenario['edit']).write_text('child edit\n')
        result = {'thread': {'id': params.get('threadId', thread)}, 'model': scenario.get('model', params['model']),
                  'modelProvider': 'openai', 'approvalPolicy': 'never',
                  'sandbox': {'type': scenario.get('sandbox', 'readOnly'), 'networkAccess': False}}
        for field in ('thread', 'sandbox'):
            if scenario.get('invalid_object') == field:
                result[field] = None
        if method == 'thread/resume':
            if scenario.get('drop_tools'):
                result['dynamicTools'] = [{'name': 'impl_read_file'}, {'name': 'impl_command'}]
            send({'id': request_id, 'result': result})
            baseline = {'inputTokens': 500, 'cachedInputTokens': 100, 'cacheWriteInputTokens': 50,
                        'outputTokens': 200, 'reasoningOutputTokens': 150, 'totalTokens': 700}
            if not scenario.get('no_token_replay'):
                send({'method': 'thread/tokenUsage/updated', 'params': {'threadId': thread,
                      'turnId': 'previous-turn', 'tokenUsage': {'total': baseline}}})
            continue
    elif method == 'turn/start':
        Path('turn-request.json').write_text(json.dumps(params))
        if scenario.get('stderr'):
            print(scenario['stderr'], file=sys.stderr, flush=True)
        if scenario.get('early_wait'):
            send({'method': 'turn/started', 'params': {'threadId': thread, 'turn': {'id': turn}}})
            complete()
            continue
        if scenario.get('bad_ack'):
            send({'method': 'turn/started', 'params': {'threadId': thread, 'turn': {'id': turn}}})
            complete()
            if scenario['bad_ack'] == 'broken':
                print('not-json', flush=True)
                sys.exit(0)
            send({'id': request_id, 'error': {'code': -32000, 'message': 'request failed',
                  'data': {'codexErrorInfo': 'usageLimitExceeded'}}})
            continue
        if scenario.get('rpc_error'):
            send({'id': request_id, 'error': {'code': -32000, 'message': 'request failed', 'data': {'codexErrorInfo': scenario['rpc_error']}}})
            continue
        if scenario.get('malformed'):
            print('not-json', flush=True)
            sys.exit(0)
        send({'id': request_id, 'result': {'turn': {'id': turn}}})
        if scenario.get('tool'):
            send({'id': 700, 'method': 'item/tool/call', 'params': {'threadId': thread, 'turnId': turn, 'callId': 'call-test', **scenario['tool']}})
        else:
            complete()
        continue
    elif method == 'turn/interrupt':
        Path('interrupt-request.json').write_text(json.dumps(params))
        send({'id': request_id, 'error': {'code': -32000, 'message': 'interrupt rejected'}})
        continue
    else:
        send({'id': request_id, 'error': {'code': -32601, 'message': 'unknown method'}})
        continue
    send({'id': request_id, 'result': result})
