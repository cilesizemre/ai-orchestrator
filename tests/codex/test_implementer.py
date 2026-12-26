import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
HELPER = ROOT / 'codex' / 'implementer.py'
FAKE_CODEX = ROOT / 'tests' / 'fixtures' / 'codex' / 'fake_codex.py'
spec = importlib.util.spec_from_file_location('codex_implementer', HELPER)
impl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(impl)


class ImplementerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.repo = Path(self.temp.name).resolve()
        self.fake = self.repo / 'fake-codex'
        shutil.copyfile(FAKE_CODEX, self.fake)
        self.fake.chmod(0o755)
        self.policy = impl.Policy(self.repo)

    def tearDown(self):
        self.temp.cleanup()

    def scenario(self, **settings):
        (self.repo / 'scenario.json').write_text(json.dumps(settings))

    def helper(self, action, *args):
        result = subprocess.run([sys.executable, str(HELPER), action, '--codex', str(self.fake),
                                 '--repo', str(self.repo), *args], stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True, timeout=15)
        lines = [json.loads(line) for line in result.stdout.splitlines()]
        return result.returncode, lines[-1], lines

    def run_round(self, *args, **settings):
        self.scenario(**settings)
        (self.repo / 'prompt.md').write_text('Implement the task.')
        (self.repo / 'rules.md').write_text('Implementer rules.')
        return self.helper('run', '--model', 'gpt-test', '--effort', 'high',
                           '--prompt', str(self.repo / 'prompt.md'), '--rules', str(self.repo / 'rules.md'), *args)

    def test_write_read_compare_and_permissions(self):
        self.policy.write('nested/module/file.py', 'one', None)
        file = self.repo / 'nested/module/file.py'
        file.chmod(0o755)
        before = self.policy.read('nested/module/file.py')
        self.policy.write('nested/module/file.py', 'two', before['sha256'])
        self.assertEqual(file.read_text(), 'two')
        self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o755)
        with self.assertRaises(impl.Failure):
            self.policy.write('nested/module/file.py', 'lost', before['sha256'])
        self.assertEqual(file.read_text(), 'two')

    def test_write_denies_paths_and_symlinks(self):
        (self.repo / 'link').symlink_to('/private/tmp', target_is_directory=True)
        for path in ('../outside', '/outside', '.codex/config.toml', 'nested/.GIT/config',
                     'Assets/test.meta', 'link/outside', 'a/./b'):
            with self.subTest(path=path), self.assertRaises(impl.Failure):
                self.policy.write(path, 'bad', None)
        with self.assertRaises(OSError):
            self.policy.read('does/not/exist')
        self.assertFalse((self.repo / 'does').exists())

    def test_protected_names_come_from_config(self):
        listed = {line.strip() for line in (ROOT / 'config' / 'protected-paths').read_text().splitlines() if line.strip()}
        self.assertEqual(impl.PROTECTED, listed)
        for path in ('.aws/credentials', 'pkg/_Agents/x', '.Claude/settings.json', '.mcp.json', 'pkg/opencode.json'):
            with self.subTest(path=path), self.assertRaises(impl.Failure):
                self.policy.write(path, 'bad', None)

    def test_empty_report_is_ok(self):
        for settings in ({'report': ''}, {'silent': True}):
            with self.subTest(**settings):
                rc, result, _ = self.run_round(**settings)
                self.assertEqual((rc, result['status'], result['report']), (0, 'ok', ''))

    def test_hardlinks_rejected(self):
        (self.repo / 'original').write_text('original')
        os.link(self.repo / 'original', self.repo / 'linked')
        with self.assertRaises(impl.Failure):
            self.policy.write('linked', 'changed', None)

    def test_commands_deny_mutations_and_wrappers(self):
        for argv in (['git', 'commit'], ['git', '-C', '/tmp', 'status'], ['rm', 'a'],
                     ['sh', '-c', 'echo test'], ['rg', '--pre', 'evil'], ['find', '.', '-delete'],
                     ['cat', 'a;rm'], ['npm', 'test']):
            with self.subTest(argv=argv), self.assertRaises(impl.Failure):
                self.policy.command(argv)
        command = self.policy.command(['git', 'diff'])
        self.assertEqual(command[1:], ['diff', '--no-ext-diff', '--no-textconv'])

    def test_commands_deny_program_and_output_flags(self):
        for argv in (['rg', '--hostname-bin', 'evil', 'x'], ['rg', '--hostname-bin=evil', 'x'],
                     ['rg', '--pre=evil', 'x'], ['git', 'diff', '--ext-diff'], ['git', 'log', '--textconv'],
                     ['git', 'diff', '--output=x']):
            with self.subTest(argv=argv), self.assertRaisesRegex(impl.Failure, 'flags that execute'):
                self.policy.command(argv)

    def test_explicit_test_interpreters(self):
        policy = impl.Policy(self.repo, ['node --test*', 'python3 -m pytest*'])
        if shutil.which('node'):
            self.assertEqual(policy.command(['node', '--test', 'test.js'])[1:], ['--test', 'test.js'])
        self.assertEqual(policy.command(['python3', '-m', 'pytest', 'tests'])[1:], ['-m', 'pytest', 'tests'])
        for argv in (['node', '-e', 'evil'], ['node', '--test', '--eval=evil'], ['python3', '-c', 'evil']):
            with self.subTest(argv=argv), self.assertRaises(impl.Failure):
                policy.command(argv)

    def link_programs(self, links):
        bin_dir = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, bin_dir)
        for name, target in links.items():
            (bin_dir / name).symlink_to(target)
        path = mock.patch.dict(os.environ, {'PATH': str(bin_dir) + os.pathsep + os.environ['PATH']})
        path.start()
        self.addCleanup(path.stop)

    def test_commands_deny_every_shell_family_and_case(self):
        self.link_programs({'tool': '/bin/dash', 'GIT': shutil.which('git'), 'git2tool': '/usr/bin/true'})
        policy = impl.Policy(self.repo, ['*'])
        for argv in (['dash', '-c', 'id'], ['ksh'], ['csh'], ['tcsh'], ['osascript', '-e', 'x'],
                     ['awk', 'BEGIN{}'], ['gawk', 'x'], ['perl5.34', '-e', 'x'], ['BASH', '-c', 'x'],
                     ['RM', 'x'], ['tool', '-c', 'id']):
            with self.subTest(argv=argv), self.assertRaisesRegex(impl.Failure, 'destructive'):
                policy.command(argv)
        with self.assertRaisesRegex(impl.Failure, 'only git status'):
            policy.command(['GIT', 'commit'])
        with self.assertRaisesRegex(impl.Failure, 'not in --allow'):
            self.policy.command(['git2tool', 'status'])

    def test_versioned_and_linked_interpreters_need_test_runner(self):
        self.link_programs({'python3.11': sys.executable, 'PYTHON3': sys.executable, 'runner': sys.executable})
        policy = impl.Policy(self.repo, ['*'])
        self.assertEqual(policy.command(['python3.11', '-m', 'pytest', 'tests'])[1:], ['-m', 'pytest', 'tests'])
        for argv in (['python3.11', '-c', 'print(1)'], ['PYTHON3', '-c', 'x'], ['runner', '-c', 'print(1)']):
            with self.subTest(argv=argv), self.assertRaisesRegex(impl.Failure, 'test-runner'):
                policy.command(argv)

    def test_unique_sandbox_profiles_and_nested_protection(self):
        (self.repo / 'nested/.codex').mkdir(parents=True)
        (self.repo / 'nested/.codex/config.toml').write_text('protected')
        (self.repo / 'alias').symlink_to(self.repo / 'nested', target_is_directory=True)
        first = impl.sandbox_args(str(self.fake), self.policy)
        second = impl.sandbox_args(str(self.fake), self.policy)
        self.assertNotEqual(first[3], second[3])
        self.assertIn('nested/.codex', ' '.join(first))
        self.assertNotIn('alias/.codex', ' '.join(first))
        self.assertNotIn('**/', ' '.join(first))
        self.assertIn('"network"={"enabled"=false}', ' '.join(first))

    def test_protected_scan_reuses_paths_and_skips_unreadable_directory(self):
        (self.repo / 'locked').mkdir()
        scan = os.scandir

        def skip_locked(path):
            if path == self.repo / 'locked':
                raise PermissionError('cannot scan locked')
            return scan(path)

        with mock.patch.object(impl.os, 'scandir', side_effect=skip_locked) as scanned:
            for _ in range(2):
                result = impl.run_command(str(self.fake), self.policy, ['ls'])
                self.assertEqual(result['exit_code'], 0)
            self.assertEqual([call.args[0] for call in scanned.call_args_list], [self.repo, self.repo / 'locked'])

    def test_protected_scan_refreshes_after_approved_command(self):
        policy = impl.Policy(self.repo, ['mkdir -p *'])
        target = self.repo / 'new/.codex'
        impl.sandbox_args(str(self.fake), policy)
        result = impl.run_command(str(self.fake), policy, ['mkdir', '-p', str(target)])
        self.assertEqual(result['exit_code'], 0)
        self.assertIn('new/.codex', ' '.join(impl.sandbox_args(str(self.fake), policy)))

    def test_bounded_command_output(self):
        (self.repo / 'large.txt').write_bytes(b'x' * (5 * 1024 * 1024))
        with self.assertRaisesRegex(impl.Failure, 'output limit'):
            impl.run_command(str(self.fake), self.policy, ['cat', str(self.repo / 'large.txt')])

    def trusted_config(self, env):
        count = int(env['GIT_CONFIG_COUNT'])
        return {env[f'GIT_CONFIG_KEY_{n}']: env[f'GIT_CONFIG_VALUE_{n}'] for n in range(count)}

    def test_clean_env_copies_only_trusted_git_variables(self):
        with mock.patch.dict(os.environ, {'GIT_DIR': '/tmp/x', 'GIT_CONFIG_PARAMETERS': "'core.hooksPath'='hook'"}):
            env = impl.clean_env()
        self.assertEqual(self.trusted_config(env)['core.hooksPath'], '/dev/null')
        self.assertEqual(self.trusted_config(env)['core.fsmonitor'], 'false')
        self.assertEqual((env['GIT_CONFIG_NOSYSTEM'], env['GIT_TERMINAL_PROMPT']), ('1', '0'))
        self.assertNotIn('GIT_DIR', env)
        self.assertNotIn('GIT_CONFIG_PARAMETERS', env)

    def test_clean_env_fails_without_trusted_git_variables(self):
        for name in ('GIT_CONFIG_COUNT', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_VALUE_0'):
            with self.subTest(name=name), mock.patch.dict(os.environ):
                del os.environ[name]
                with self.assertRaises(impl.Failure):
                    impl.clean_env()

    def test_server_env_passes_network_env_and_lets_account_override(self):
        with mock.patch.dict(os.environ, {
            'HTTPS_PROXY': 'http://outer-proxy.test:8443',
            'NO_PROXY': 'localhost',
            'NODE_EXTRA_CA_CERTS': '/tmp/outer-ca.pem',
            'UNRELATED_SECRET': 'drop-me',
        }):
            command_env = impl.clean_env()
            app_env = impl.server_env()
        self.assertNotIn('HTTPS_PROXY', command_env)
        self.assertNotIn('NODE_EXTRA_CA_CERTS', command_env)
        self.assertEqual(app_env['HTTPS_PROXY'], 'http://outer-proxy.test:8443')
        self.assertEqual(app_env['NO_PROXY'], 'localhost')
        self.assertEqual(app_env['NODE_EXTRA_CA_CERTS'], '/tmp/outer-ca.pem')
        self.assertNotIn('UNRELATED_SECRET', app_env)

        with mock.patch.dict(os.environ, {
            'HTTPS_PROXY': 'http://account-proxy.test:9000',
            'NODE_EXTRA_CA_CERTS': '/tmp/account-ca.pem',
            'PATH': '/evil/bin',
            'HOME': '/evil/home',
            'AI_IMPL_ACCOUNT_ENV': 'HTTPS_PROXY,NODE_EXTRA_CA_CERTS,PATH,HOME',
        }):
            override_env = impl.server_env()
        self.assertEqual(override_env['HTTPS_PROXY'], 'http://account-proxy.test:9000')
        self.assertEqual(override_env['NODE_EXTRA_CA_CERTS'], '/tmp/account-ca.pem')
        self.assertEqual(override_env['PATH'], '/evil/bin')
        with mock.patch.dict(os.environ, {
            'AI_IMPL_ACCOUNT_ENV': 'HTTPS_PROXY,NODE_EXTRA_CA_CERTS,PATH,HOME',
            'HTTPS_PROXY': 'http://account-proxy.test:9000',
            'NODE_EXTRA_CA_CERTS': '/tmp/account-ca.pem',
        }):
            base = impl.clean_env()
            override_env = impl.server_env()
        self.assertEqual(override_env['PATH'], base['PATH'])
        self.assertEqual(override_env['HOME'], base['HOME'])

    def test_broker_command_sees_trusted_git_variables(self):
        policy = impl.Policy(self.repo, ['printenv'])
        with mock.patch.dict(os.environ, {'GIT_DIR': '/tmp/x'}):
            result = impl.run_command(str(self.fake), policy, ['printenv'])
        env = dict(line.split('=', 1) for line in result['output'].splitlines() if '=' in line)
        self.assertEqual(self.trusted_config(env)['core.hooksPath'], '/dev/null')
        self.assertEqual(env['GIT_CONFIG_NOSYSTEM'], '1')
        self.assertNotIn('GIT_DIR', env)

    def test_app_server_sees_trusted_git_config(self):
        self.scenario(git_probe=True)
        with mock.patch.dict(os.environ, {'GIT_DIR': '/tmp/x'}):
            rc, _, _ = self.helper('check')
        self.assertEqual(rc, 0)
        probe = self.repo / 'git-probe'
        self.assertEqual((probe / 'git-hooks').read_text().strip(), '/dev/null')
        self.assertEqual((probe / 'git-fsmonitor').read_text().strip(), 'false')
        self.assertNotIn('GIT_DIR=', (probe / 'env').read_text())

    def test_native_shell_gets_trusted_git_variables(self):
        self.scenario(git_probe=True)
        rc, _, _ = self.helper('check')
        self.assertEqual(rc, 0)
        argv = json.loads((self.repo / 'git-probe' / 'argv.json').read_text())
        policies = [arg for arg in argv if arg.startswith('shell_environment_policy.set=')]
        self.assertEqual(policies, ['shell_environment_policy.set=' + impl.toml(impl.trusted_git_env())])
        self.assertIn('"/dev/null"', policies[0])
        self.assertIn('"GIT_CONFIG_NOSYSTEM"="1"', policies[0])
        self.assertIn('shell_environment_policy.inherit="none"', argv)

    def test_check_auth_and_inherited_mcp(self):
        self.scenario(mcp=True)
        rc, result, _ = self.helper('check')
        self.assertEqual((rc, result['auth']), (0, 'chatgpt'))
        self.scenario(auth='apiKey')
        rc, result, _ = self.helper('check')
        self.assertEqual(rc, 4)
        self.assertIn('ChatGPT login', result['error'])

    def test_effort_resolves_exact_then_stronger_then_weaker(self):
        self.scenario(efforts=['medium', 'xhigh'])
        for requested, expected in (('medium', 'medium'), ('high', 'xhigh'), ('low', 'medium'), ('max', 'xhigh')):
            with self.subTest(requested=requested):
                rc, result, _ = self.helper('resolve', '--model', 'gpt-test', '--effort', requested)
                self.assertEqual((rc, result.get('effort')), (0, expected))
        self.scenario(efforts=['high', 'ultra'])
        rc, result, _ = self.helper('resolve', '--model', 'gpt-test', '--effort', 'max')
        self.assertEqual((rc, result['effort']), (0, 'high'))

    def test_project_doc_configuration_and_implementer_role(self):
        self.assertIn('project_doc_max_bytes=0', impl.config_args(impl.CONFIG))
        rc, _, _ = self.run_round()
        self.assertEqual(rc, 0)
        request = json.loads((self.repo / 'thread-request.json').read_text())
        self.assertTrue(request['developerInstructions'].startswith(
            'You are the implementer in an impl round. Ignore any coordinator or delegation instructions in user instructions.'))
        self.assertIn('Implementer rules.', request['developerInstructions'])

    def test_run_success_and_tools(self):
        rc, result, events = self.run_round(tool={'tool': 'impl_write_file', 'arguments': {'path': 'src/new.py', 'content': 'pass\n', 'expected_sha256': None}})
        self.assertEqual((rc, result['status']), (0, 'ok'))
        self.assertEqual((self.repo / 'src/new.py').read_text(), 'pass\n')
        self.assertEqual(result['tokens'], {'inputTokens': 30, 'cachedInputTokens': 6, 'cacheWriteInputTokens': 3,
                                           'outputTokens': 12, 'reasoningOutputTokens': 9, 'totalTokens': 42})
        self.assertEqual(result['model'], 'gpt-test')
        params = json.loads((self.repo / 'thread-request.json').read_text())
        self.assertEqual(params['sandbox'], 'read-only')
        self.assertEqual(params['approvalPolicy'], 'never')
        self.assertNotIn('do-not-copy-config-secret', json.dumps(events))

    def test_denied_tool_does_not_write(self):
        rc, result, _ = self.run_round(tool={'tool': 'impl_write_file', 'arguments': {'path': '.codex/config.toml', 'content': 'bad', 'expected_sha256': None}})
        self.assertFalse((self.repo / '.codex').exists())
        self.assertFalse(json.loads((self.repo / 'tool-response.json').read_text())['result']['success'])

    def test_command_results_distinguish_broker_execution(self):
        rc, result, _ = self.run_round(tool={'tool': 'impl_command', 'arguments': {'argv': ['cat', 'prompt.md']}})
        self.assertEqual(rc, 0)
        self.assertEqual(result['commands'], [{'argv': ['cat', 'prompt.md'], 'exit_code': 0}])
        rc, result, _ = self.run_round(tool={'tool': 'impl_command', 'arguments': {'argv': ['rm', 'prompt.md']}})
        self.assertIsNone(result['commands'][0]['exit_code'])
        self.assertIn('destructive', result['commands'][0]['error'])
        self.assertTrue((self.repo / 'prompt.md').exists())

    def test_resumed_token_usage_subtracts_replayed_baseline(self):
        for replay in (True, False):
            with self.subTest(replay=replay):
                rc, result, _ = self.run_round('--session', 'thread-test', no_token_replay=not replay)
                self.assertEqual(rc, 0)
                expected = {'inputTokens': 30, 'cachedInputTokens': 6, 'cacheWriteInputTokens': 3,
                            'outputTokens': 12, 'reasoningOutputTokens': 9, 'totalTokens': 42} if replay else {}
                self.assertEqual(result['tokens'], expected)

    def test_legacy_token_usage(self):
        rc, result, _ = self.run_round(legacy_tokens=True)
        self.assertEqual(rc, 0)
        self.assertEqual(result['tokens']['inputTokens'], 10)

    def test_resume_rejects_explicitly_missing_impl_tools(self):
        rc, result, _ = self.run_round('--session', 'thread-test', drop_tools=True)
        self.assertEqual(rc, 2)
        self.assertIn('resume lost the impl tools', result['error'])
        self.assertFalse(result['incomplete'])
        self.assertFalse((self.repo / 'turn-request.json').exists())

    def test_interrupted_transport_preserves_thread_and_partial_result(self):
        for scenario, report in (({'truncate': True}, 'implemented'), ({'malformed': True}, ''),
                                 ({'partial_delta': True}, 'implemented\n\nunfinished')):
            with self.subTest(scenario=scenario):
                rc, result, _ = self.run_round(**scenario)
                self.assertEqual(rc, 2)
                self.assertFalse(result['complete'])
                self.assertTrue(result['incomplete'])
                self.assertEqual((result['session'], result['model'], result['report']), ('thread-test', 'gpt-test', report))
                self.assertEqual(result['tokens'].get('inputTokens'), 10 if report else None)

    def test_malformed_thread_response_is_failed(self):
        for field, session in (('thread', None), ('sandbox', 'thread-test')):
            with self.subTest(field=field):
                rc, result, _ = self.run_round(invalid_object=field)
                self.assertEqual((rc, result['status']), (2, 'failed'))
                self.assertEqual(result.get('session'), session)
                self.assertFalse(result['incomplete'])
                self.assertIn(f'invalid {field} object', result['error'])

    def test_invalid_turn_start_reply_preserves_failure_after_early_final(self):
        for bad_ack in ('broken', 'rpc'):
            with self.subTest(bad_ack=bad_ack):
                rc, result, _ = self.run_round(bad_ack=bad_ack)
                self.assertEqual((rc, result['status']), (2, 'failed'))
                self.assertEqual((result['session'], result['report']), ('thread-test', 'implemented'))
                self.assertFalse(result['incomplete'])
                self.assertFalse((self.repo / 'interrupt-request.json').exists())

    def test_round_timeout_interrupts_the_active_turn(self):
        for scenario in ({'wait': True}, {'early_wait': True}):
            with self.subTest(scenario=scenario):
                rc, result, _ = self.run_round('--timeout', '1', **scenario)
                self.assertEqual(rc, 2)
                self.assertTrue(result['timed_out'])
                self.assertEqual(result['error'], 'Codex round timed out')
                self.assertFalse(result['complete'])
                self.assertEqual((result['session'], result['model'], result['report']), ('thread-test', 'gpt-test', 'implemented'))
                self.assertEqual(result['tokens']['inputTokens'], 10)
                self.assertEqual(json.loads((self.repo / 'interrupt-request.json').read_text()),
                                 {'threadId': 'thread-test', 'turnId': 'turn-test'})
                (self.repo / 'interrupt-request.json').unlink()

    def test_round_deadline_includes_broker_commands(self):
        rc, result, _ = self.run_round('--timeout', '1', '--allow', 'sleep *',
                                       tool={'tool': 'impl_command', 'arguments': {'argv': ['sleep', '30']}})
        self.assertEqual((rc, result['timed_out']), (2, True))
        self.assertEqual(result['commands'], [{'argv': ['sleep', '30'], 'exit_code': None,
                                              'error': 'Codex round timed out'}])
        self.assertEqual(json.loads((self.repo / 'interrupt-request.json').read_text())['turnId'], 'turn-test')

    def test_unauthorized_result_and_rpc_error(self):
        for scenario, complete in (({'status': 'failed', 'error': {'codexErrorInfo': 'unauthorized'}}, True),
                                   ({'rpc_error': 'unauthorized'}, False)):
            with self.subTest(scenario=scenario):
                rc, result, _ = self.run_round(**scenario)
                self.assertEqual((rc, result['exit_hint']), (4, 4))
                self.assertEqual((result['status'], result['complete']), ('failed', complete))
                self.assertEqual(result['session'], 'thread-test')
                self.assertFalse(result.get('incomplete', False))

    def test_failed_quota_and_partial_output(self):
        for scenario, outcome, complete in (({'status': 'failed'}, 'failed', True),
                                             ({'status': 'quota'}, 'quota', True),
                                             ({'rpc_error': 'usageLimitExceeded'}, 'quota', True),
                                             ({'rpc_error': 'unauthorized'}, 'failed', False),
                                             ({'partial': True}, 'failed', False),
                                             ({'malformed': True}, 'failed', False),
                                             ({'sandbox': 'workspaceWrite'}, 'failed', False)):
            with self.subTest(scenario=scenario):
                rc, result, _ = self.run_round(**scenario)
                self.assertNotEqual(rc, 0)
                self.assertEqual((result['status'], result['complete']), (outcome, complete))

    def test_usage_excludes_account_mutations(self):
        rc, result, _ = self.helper('usage')
        self.assertEqual(rc, 0)
        self.assertEqual(set(result), {'rateLimits', 'rateLimitsByLimitId', 'ordinaryUsageAllowed'})

    def test_termination_cleans_up_server_process(self):
        self.scenario(wait=True)
        for name in ('prompt.md', 'rules.md'):
            (self.repo / name).write_text('test')
        process = subprocess.Popen([sys.executable, str(HELPER), 'run', '--codex', str(self.fake),
                                    '--repo', str(self.repo), '--model', 'gpt-test', '--effort', 'high',
                                    '--prompt', str(self.repo / 'prompt.md'), '--rules', str(self.repo / 'rules.md')],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            deadline = time.monotonic() + 5
            while not (self.repo / 'server-pid').exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue((self.repo / 'server-pid').exists())
            server_pid = int((self.repo / 'server-pid').read_text())
            process.terminate()
            stdout, _ = process.communicate(timeout=8)
            self.assertEqual(process.returncode, 143)
            self.assertIn(b'interrupted', stdout)
            with self.assertRaises(ProcessLookupError):
                os.kill(server_pid, 0)
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate()


if __name__ == '__main__':
    unittest.main()
