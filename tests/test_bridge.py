"""Integration tests for Android's core adapter using real logs, Git and local endpoints."""
import asyncio
from contextlib import contextmanager
import json
import os
from pathlib import Path
import queue
import shlex
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import httpx

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / 'app/src/main/assets/runtime'
sys.path.insert(0, str(RUNTIME))
from core_bridge import Application, android_instructions
from kaipi.store import Log
from kaipi import core, providers, graph
from kaipi.ledger import Price
from kaipi.model import Usage
from kaipi.providers import Reply


class Echo:
    model = 'test/model'
    def count_tokens(self, text):
        return len(text) // 4
    def complete(self, system, messages, cache_points):
        return Reply(content=[{'type': 'text', 'text': 'A useful answer.'}], stop_reason='end_turn', usage=Usage(input_uncached=30, output=10))


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.cwd = Path(self.temp.name)
        self.old_cwd = Path.cwd()
        os.chdir(self.cwd)
        self.env = patch.dict(os.environ, {'XDG_CONFIG_HOME': str(self.cwd / 'config'), 'XDG_CACHE_HOME': str(self.cwd / 'cache')})
        self.env.start()
        subprocess.run(['git', 'init', '-q', self.cwd], check=True)
        providers.save_auth('ollama', models=['fixture'])
        providers.use_model('ollama', 'fixture')
        self.events = queue.Queue()
        self.app = Application(self.cwd, self.events.put)
        self.app.session._provider = self.app.session._cheap = Echo()
        self.app.session.rename('Adapter test')
    def tearDown(self):
        self.app.session.stop()
        if self.app.worker:
            self.app.worker.join(5)
        self.env.stop()
        os.chdir(self.old_cwd)
        self.temp.cleanup()
    def operation(self, op, body):
        self.app.dispatch(op, body)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            event = self.events.get(timeout=10)
            if event.get('event') == 'settled':
                self.assertFalse(event['data']['busy'])
                return event['data']
        self.fail('turn did not settle')
    def turn(self, text='hello', explore=False):
        return self.operation('turn', {'text': text, 'explore': explore})
    def retry(self):
        return self.operation('retry', {})

    @contextmanager
    def running_turn(self):
        entered, release = threading.Event(), threading.Event()

        class Waiting(Echo):
            def complete(self, *args):
                entered.set()
                if not release.wait(10):
                    raise TimeoutError('Test did not release the model')
                return super().complete(*args)

        self.app.session._provider = Waiting()
        self.app.dispatch('turn', {'text': 'waiting for the model'})
        try:
            self.assertTrue(entered.wait(5))
            self.assertTrue(self.app.session.busy)
            yield
        finally:
            release.set()
            self.app.worker.join(5)
            self.assertFalse(self.app.session.busy)

    def test_inactive_session_summaries_follow_log_changes(self):
        self.turn()
        original = self.app.session.log.path
        self.app.dispatch('new', {})
        cold = Application(self.cwd, self.events.put)
        with patch.object(Log, 'open', wraps=Log.open) as read:
            # A fresh adapter can list inactive chats without opening their logs.
            self.assertIn('Adapter test', [row['name'] for row in cold.session_list()])
            self.app.snapshot()
            self.app.snapshot()
            self.assertEqual(read.call_count, 0)
            before = original.read_bytes()
            original.write_bytes(before + b'{"incomplete":')
            other = next(item for item in self.app.snapshot()['sessions'] if item['id'] == original.stem)
            self.assertEqual(other['turns'], 1)
            self.assertEqual(read.call_count, 1)
            self.assertEqual(original.read_bytes(), before + b'{"incomplete":')
            original.write_bytes(before + b'{not json}\n')
            other = next(item for item in self.app.snapshot()['sessions'] if item['id'] == original.stem)
            self.assertTrue(other['unavailable'])
            self.assertEqual(original.read_bytes(), before + b'{not json}\n')
            original.write_bytes(before)
            restored = next(item for item in self.app.snapshot()['sessions'] if item['id'] == original.stem)
            self.assertEqual(restored['name'], 'Adapter test')
            self.assertEqual(restored['turns'], 1)
            self.assertFalse(restored.get('unavailable'))
            original.unlink()
            self.assertFalse(any(item['id'] == original.stem for item in self.app.snapshot()['sessions']))

    def test_resume_restores_branch_and_pending_graft_across_sessions(self):
        root = self.turn('root')['leaf']
        main = self.turn('main')['leaf']
        self.app.dispatch('go', {'id': root})
        branch = self.turn('side', explore=True)
        source = {'id': main, 'depth': 'leaf'}
        staged = self.app.dispatch('graft', source)
        with self.assertRaises(ValueError):
            self.app.dispatch('graft', source)
        self.assertEqual([], self.app.dispatch('new', {})['pending'])
        self.turn('a different conversation')

        reopened = Application(self.cwd, self.events.put)
        restored = reopened.dispatch('resume', {'id': branch['session']})
        self.assertEqual(branch['leaf'], restored['leaf'])
        self.assertEqual(main, restored['trunk'])
        self.assertEqual(staged['pending'], restored['pending'])
        self.assertEqual([], reopened.dispatch('unstage', {'id': main})['pending'])
        self.assertEqual([], Application(self.cwd, self.events.put).snapshot()['pending'])

    def test_resume_current_session_refreshes_a_stale_writer(self):
        first = self.turn('root')
        other = Application(self.cwd, self.events.put)
        with self.running_turn():
            with self.assertRaises(core.BusyError):
                other.dispatch('rename', {'name': 'while busy'})
        with self.assertRaises(core.BusyError):
            other.dispatch('go', {'id': first['leaf']})
        refreshed = other.dispatch('resume', {'id': first['session']})
        self.assertEqual(self.app.snapshot()['history'], refreshed['history'])
        self.assertEqual(first['leaf'], other.dispatch('go', {'id': first['leaf']})['leaf'])

    def test_reopen_recovers_saved_branch_when_the_cursor_write_was_interrupted(self):
        root = self.turn('root')['leaf']
        path = self.app.session.cursor_path
        previous = path.read_bytes()
        branch = self.turn('side', explore=True)
        # Simulate a crash after the turn reached disk, before its cursor did.
        path.write_bytes(previous)
        reopened = Application(self.cwd, self.events.put)
        self.assertEqual(branch['leaf'], reopened.snapshot()['leaf'])
        self.assertEqual(previous, path.read_bytes())
        reopened.dispatch('go', {'id': root})
        self.assertEqual(root, Application(self.cwd, self.events.put).snapshot()['leaf'])

    def test_truncated_session_resumes_without_repair_until_append(self):
        first = self.turn('before interruption')
        path = self.app.session.log.path
        self.app.dispatch('new', {})
        original = path.read_bytes()
        interrupted = original + b'{"incomplete":'
        path.write_bytes(interrupted)
        resumed = self.app.dispatch('resume', {'id': first['session']})
        self.assertEqual(resumed['history'], first['history'])
        self.assertEqual(path.read_bytes(), interrupted)
        self.app.session._provider = self.app.session._cheap = Echo()
        self.turn('after interruption')
        self.assertTrue(path.read_bytes().startswith(original))
        self.assertEqual(len(Log.open(path).state.nodes), 2)

    def test_android_environment_is_injected_only_for_new_android_sessions(self):
        self.assertEqual('', android_instructions(self.cwd))
        original = self.turn('before upgrading')['session']
        old_path = self.app.session.log.path
        original_prompt, old_log = self.app.session.log.state.system_prompt, old_path.read_bytes()
        with patch('core_bridge.sys.getandroidapilevel', return_value=34, create=True):
            self.app = Application(self.cwd, self.events.put)
            self.assertEqual(original_prompt, self.app.session.log.state.system_prompt)
            self.assertEqual(old_log, old_path.read_bytes())
            self.app.dispatch('new', {})
            self.app.session.rename('Android environment')
            prompt = self.app.session.log.state.system_prompt
            self.assertIn('kaipi for Android', prompt)
            self.assertIn('API 34', prompt)
            self.assertIn('/system/bin/sh', prompt)
            self.assertIn('[Open page](./index.html)', prompt)
            self.assertIn('HTML previews are offline', prompt)
            self.assertIn(str(self.cwd.resolve()), prompt)
            self.assertIn(str(Path.home()), prompt)
            self.assertIn(self.app.app_instructions, prompt)
            self.assertEqual(self.app.app_instructions, self.app.session.log.state.app_instructions)
            systems = []
            class AndroidCapture(Echo):
                def complete(self, system, *args):
                    systems.append(system)
                    return super().complete(system, *args)
            self.app.session._provider = self.app.session._cheap = AndroidCapture()
            self.turn('run on Android')
            self.retry()
            self.assertEqual([prompt, prompt], systems)
            saved = self.app.session.log.path.read_bytes()
            self.app = Application(self.cwd, self.events.put)
            self.assertEqual(prompt, self.app.session.log.state.system_prompt)
            self.assertEqual(saved, self.app.session.log.path.read_bytes())
            self.app.dispatch('resume', {'id': original})
            self.assertEqual(original_prompt, self.app.session.log.state.system_prompt)
            self.assertEqual(old_log, old_path.read_bytes())
            empty = self.cwd / 'fresh-workspace'
            empty.mkdir()
            subprocess.run(['git', 'init', '-q', str(empty)], check=True)
            fresh = Application(empty, lambda event: None)
            self.assertIn('kaipi for Android', fresh.session.log.state.system_prompt)
            self.assertIn(str(empty.resolve()), fresh.session.log.state.app_instructions)

    def test_legacy_session_reopens_without_rewriting_its_prompt_or_log(self):
        original = self.turn('legacy question')
        path = self.app.session.log.path
        rows = [json.loads(line) for line in path.read_text().splitlines()]
        for row in rows:
            if row['type'] == 'session_started': row.pop('app_instructions', None)
        path.write_text(''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in rows))
        frozen = self.app.session.log.state.system_prompt
        before = path.read_bytes()
        (self.cwd / 'AGENTS.md').write_text('NEW PROJECT INSTRUCTIONS')
        self.app = Application(self.cwd, self.events.put)
        self.assertEqual(original['history'], self.app.snapshot()['history'])
        self.assertEqual('', self.app.session.log.state.app_instructions)
        self.assertEqual(frozen, self.app.session.log.state.system_prompt)
        self.assertEqual(before, path.read_bytes())
        self.app.session._provider = self.app.session._cheap = Echo()
        continued = self.turn('continue the legacy session')
        self.assertEqual(2, len(continued['history']))
        self.assertEqual(frozen, self.app.session.log.state.system_prompt)

    def test_shared_application_instructions_survive_android_new_retry_and_resume(self):
        shared = core.Session(self.cwd, new=True, app_instructions='SHARED APPLICATION RULE')
        shared.rename('Shared application')
        shared._provider = shared._cheap = Echo()
        core.run_input(shared, 'shared question')
        path, frozen = shared.log.path, shared.log.state.system_prompt
        before = path.read_bytes()
        self.app = Application(self.cwd, self.events.put)
        self.assertEqual(frozen, self.app.session.log.state.system_prompt)
        self.assertEqual(before, path.read_bytes())
        self.app.dispatch('new', {})
        self.app.session.rename('Android continuation')
        self.assertEqual('SHARED APPLICATION RULE', self.app.session.log.state.app_instructions)
        systems = []
        class Capture(Echo):
            def complete(self, system, *args):
                systems.append(system)
                return super().complete(system, *args)
        self.app.session._provider = self.app.session._cheap = Capture()
        self.turn('new question')
        self.retry()
        self.assertEqual(2, len(systems))
        self.assertTrue(all('SHARED APPLICATION RULE' in system for system in systems))
        self.app.dispatch('resume', {'id': path.stem})
        self.assertEqual(frozen, self.app.session.log.state.system_prompt)
        self.assertEqual(before, path.read_bytes())

    def test_retry_success_uses_core_and_preserves_old_attempt(self):
        from copy import deepcopy
        class Recording(Echo):
            def __init__(self): self.requests = []
            def complete(self, system, messages, points):
                self.requests.append(deepcopy(messages))
                return super().complete(system, messages, points)
        first = Recording()
        self.app.session._provider = first
        original = self.turn('original question')['leaf']
        before = self.app.session.log.state.nodes[original].model_dump()
        replacement = Recording()
        replacement.model = 'test/selected-model'
        self.app.session._provider = replacement
        state = self.retry()
        self.assertEqual(first.requests[0], replacement.requests[0])
        self.assertNotEqual(original, state['leaf'])
        self.assertIsNone(state['latest_attempt']['parent_id'])
        self.assertEqual('test/selected-model',state['latest_attempt']['model'])
        self.assertEqual(before,self.app.session.log.state.nodes[original].model_dump())
        self.assertEqual(state['leaf'],state['trunk'])
        self.assertTrue(state['retryable'])

    def test_retry_failed_turn_restores_attachments_graft_and_exploration(self):
        import base64
        from copy import deepcopy
        parent = self.turn('parent')['leaf']
        source = self.turn('source',True)['leaf']
        self.app.dispatch('go',{'id':parent})
        self.app.dispatch('graft',{'id':source,'depth':'leaf'})
        class Offline(Echo):
            def __init__(self): self.requests = []
            def complete(self, system, messages, points):
                self.requests.append(deepcopy(messages))
                if len(self.requests)==1:
                    return Reply(content=[{'type':'tool_use','id':'old','name':'bash','input':{'command':'printf OLD_TOOL_RESULT'}}],stop_reason='tool_use',usage=Usage(output=2))
                raise TimeoutError('model read timeout')
        original = Offline()
        self.app.session._provider = original
        attachment = {'name':'note.txt','data':base64.b64encode(b'FROZEN_ATTACHMENT').decode()}
        failed = self.operation('turn',{'text':'read [file1]','attachments':[attachment],'explore':True})
        attempt = failed['latest_attempt']
        self.assertTrue(failed['retryable'] and attempt['attachments'] and attempt['has_tools'])
        self.assertTrue(attempt['command_started'])
        self.assertEqual('aborted',attempt['status'])
        self.assertIn('model read timeout',failed['turn_error'])
        self.assertNotIn(attempt['id'],[turn['id'] for turn in failed['history']])
        before = self.app.session.log.state.nodes[attempt['id']].model_dump()
        class Replacement(Echo):
            def complete(self, system, messages, points):
                self.messages = deepcopy(messages)
                return super().complete(system, messages, points)
        replacement = Replacement()
        self.app.session._provider = replacement
        state = self.retry()
        self.assertEqual(original.requests[0],replacement.messages)
        self.assertIn('FROZEN_ATTACHMENT',str(replacement.messages))
        self.assertNotIn('OLD_TOOL_RESULT',str(replacement.messages))
        self.assertEqual(parent,state['latest_attempt']['parent_id'])
        self.assertFalse(state['latest_attempt'].get('command_started'))
        self.assertEqual(parent,state['trunk'])
        self.assertEqual([],state['pending'])
        self.assertEqual(before,self.app.session.log.state.nodes[attempt['id']].model_dump())

    def test_retry_is_reserved_synchronously_and_can_stop(self):
        old = self.turn()['leaf']
        entered, release = threading.Event(), threading.Event()
        class Blocked(Echo):
            def complete(self, *args):
                entered.set(); release.wait(5)
                return Reply(content=[{'type':'tool_use','id':'stopped','name':'bash','input':{'command':'touch retry-must-not-exist'}}],stop_reason='tool_use',usage=Usage(output=2))
        self.app.session._provider = Blocked()
        self.app.dispatch('retry',{})
        try:
            self.assertTrue(self.app.session.busy and entered.wait(5))
            with self.assertRaises(core.BusyError): self.app.dispatch('retry',{})
            with self.assertRaises(core.BusyError): self.app.dispatch('new',{})
            self.app.dispatch('stop',{})
        finally:
            release.set(); self.app.worker.join(5)
        state = self.app.snapshot()
        self.assertFalse(state['busy'])
        self.assertEqual(old,state['trunk'])
        self.assertEqual('aborted',state['latest_attempt']['status'])
        self.assertTrue(state['retryable'])
        self.assertFalse((self.cwd/'retry-must-not-exist').exists())

    def test_retry_rejects_node_arguments_or_changed_context_without_mutation(self):
        parent = self.turn('parent')['leaf']
        latest = self.turn('latest')['leaf']
        with self.assertRaises(ValueError): self.app.dispatch('retry',{'id':parent})
        self.app.dispatch('go',{'id':parent})
        self.assertFalse(self.app.snapshot()['retryable'])
        before = self.app.session.log.path.read_bytes(),self.app.session.cursor_path.read_bytes()
        with self.assertRaises(ValueError): self.app.dispatch('retry',{})
        self.assertEqual(before,(self.app.session.log.path.read_bytes(),self.app.session.cursor_path.read_bytes()))
        self.assertFalse(self.app.session.busy)
        self.assertEqual(latest,self.app.snapshot()['latest_attempt']['id'])

    def test_retry_survives_reload_after_preparation_failure(self):
        # Simulate a prior failure inside Core. The UI now rejects an invalid model before starting.
        providers.use_model('missing-provider','missing-model')
        self.app.session._provider = None
        self.app.start_turn('NEW ORIGINAL QUESTION')
        self.app.worker.join(10)
        state = self.app.snapshot()
        self.assertEqual('NEW ORIGINAL QUESTION',state['latest_attempt']['input'])
        self.assertEqual('aborted',state['latest_attempt']['status'])
        providers.use_model('ollama', 'fixture')
        self.events = queue.Queue()
        self.app = Application(self.cwd,self.events.put)
        self.app.session._provider = self.app.session._cheap = Echo()
        self.assertTrue(self.app.snapshot()['retryable'])
        self.assertEqual('NEW ORIGINAL QUESTION',self.app.snapshot()['latest_attempt']['input'])
        state = self.retry()
        self.assertEqual('NEW ORIGINAL QUESTION',state['history'][-1]['input'])
        self.assertEqual('',state['turn_error'])
    def test_tree_operations_are_core_operations_and_survive_reload(self):
        root = self.turn()['leaf']
        main = self.turn('main path')['leaf']
        self.app.dispatch('go', {'id': root})
        side = self.turn('different approach', True)['leaf']
        self.app.dispatch('go', {'id': main})
        self.app.dispatch('graft', {'id': side, 'depth': 'leaf'})
        state = self.app.snapshot()
        self.assertEqual([root, main], [n['id'] for n in state['history']])
        self.assertEqual(side, state['pending'][0]['src_id'])
        restored = core.Session(self.cwd)
        self.assertEqual(restored.pending, self.app.session.pending)
        self.assertEqual(main, graph.trunk(restored.log.state))
        self.app.dispatch('unstage', {'id': side})
        self.app.dispatch('archive', {'id': side})
        self.assertEqual('archived', self.app.session.log.state.nodes[side].status)
        self.app.dispatch('restore', {'id': side})
        self.app.dispatch('pin', {'id': side})
        self.assertEqual(side, self.app.snapshot()['trunk'])
        old = self.app.snapshot()['session']
        self.app.dispatch('new', {})
        self.app.dispatch('resume', {'id': old})
        self.assertEqual(side, self.app.snapshot()['leaf'])
    def test_exploration_handles_network_retry_before_output_and_disconnect_after(self):
        self.turn('trunk')
        class Streaming(Echo):
            calls = 0
            async def stream(self, system, messages, points, progress):
                self.calls += 1
                if self.calls == 1:
                    raise httpx.ReadTimeout('before response')
                if self.calls == 2:
                    cmd = {'type': 'tool_use', 'id': 't', 'name': 'bash',
                           'input': {'command': 'echo changed >> example.txt'}}
                    return Reply(content=[cmd], stop_reason='tool_use', usage=Usage(output=20))
                progress.delta('partial output')
                raise httpx.ReadTimeout('disconnected')
        provider = Streaming()
        self.app.session._provider = provider
        with patch.object(self.app, 'publish', wraps=self.events.put) as publish:
            state = self.turn('explore', explore=True)
        kinds = [call.args[0]['data'].get('kind') for call in publish.call_args_list]
        self.assertEqual(provider.calls, 3)
        self.assertEqual(kinds.count('wait'), 1)
        self.assertEqual(kinds.count('guard'), 1)
        self.assertEqual((self.cwd / 'example.txt').read_text(), 'changed\n')
        self.assertEqual(state['latest_attempt']['status'], 'aborted')
        self.assertEqual(state['latest_attempt']['content'][-1]['text'], 'partial output')
        self.assertTrue(state['retryable'])

    def test_stop_stream_preserves_partial_output_and_allows_retry(self):
        entered = threading.Event()
        class Streaming(Echo):
            async def stream(self, system, messages, points, progress):
                progress.delta('Part one')
                entered.set()
                await asyncio.sleep(30)
                raise AssertionError('stream was not cancelled')
        self.app.session._provider = Streaming()
        self.app.dispatch('turn', {'text': 'stream please'})
        self.assertTrue(entered.wait(5))
        self.app.dispatch('stop', {})
        self.app.worker.join(3)
        self.assertFalse(self.app.worker.is_alive())
        events = []
        while not self.events.empty():
            events.append(self.events.get())
        self.assertEqual(events[-1]['event'], 'settled')
        state = events[-1]['data']
        self.assertFalse(state['busy'])
        self.assertTrue(state['retryable'])
        self.assertEqual(state['history'], [])
        self.assertEqual(state['latest_attempt']['status'], 'aborted')
        self.assertEqual(state['latest_attempt']['content'], [{'kind': 'text', 'text': 'Part one'}])
        self.app.session._provider = Echo()
        self.assertEqual(self.retry()['history'][-1]['input'], 'stream please')

    def test_auto_compaction_follows_the_current_path_and_preserves_history(self):
        class LongHistory(Echo):
            def complete(self, system, messages, points):
                if len(messages) == 1 and '<transcript>' in str(messages):
                    text = '{"goal":"read","progress":"read a file","next":"review"}'
                    return Reply(content=[{'type': 'text', 'text': text}], stop_reason='end_turn', usage=Usage(output=32))
                return Reply(content=[{'type': 'text', 'text': 'original ' * 240}],
                             stop_reason='end_turn', usage=Usage(input_uncached=8500, output=500))
        self.app.session._provider = LongHistory()
        self.app.session.pricing.models[Echo.model] = Price(context=10000)
        first = self.turn('read')
        self.assertFalse(first['compacted'])
        with patch.object(self.app, 'publish', wraps=self.events.put) as publish:
            second = self.turn('continue')
        self.assertIn('compacted', [call.args[0]['data'].get('kind') for call in publish.call_args_list])
        self.assertTrue(second['compacted'])
        self.assertEqual(second['history'][:1], first['history'])
        self.assertFalse(self.app.dispatch('go', {'id': first['leaf']})['compacted'])
        self.assertTrue(self.app.dispatch('go', {'id': second['leaf']})['compacted'])

    def test_full_context_error_suggests_available_android_actions(self):
        self.app.session.pricing.models[Echo.model] = Price(context=1024)
        for language in ('zh', 'en'):
            self.app.dispatch('preferences', {'language': language})
            state = self.turn('x' * 8000)
            self.assertEqual(state['latest_attempt']['status'], 'aborted')
            self.assertNotIn('/compact', state['turn_error'])
            self.assertIn('从较早的节点继续', state['turn_error'])

    def test_stop_and_provider_failure_are_delivered_after_persistence(self):
        entered, release = threading.Event(), threading.Event()
        class Blocked(Echo):
            def complete(self, *args):
                entered.set(); release.wait(5)
                return Reply(content=[{'type':'tool_use','id':'t1','name':'bash','input':{'command':'touch must-not-exist'}}], stop_reason='tool_use', usage=Usage(output=4))
        self.app.session._provider = Blocked()
        self.app.dispatch('turn', {'text':'work'})
        self.assertTrue(entered.wait(5))
        with self.assertRaises(core.BusyError): self.app.dispatch('new', {})
        self.app.dispatch('stop', {})
        release.set()
        self.app.worker.join(5)
        self.assertFalse((self.cwd / 'must-not-exist').exists())
        events = []
        while not self.events.empty(): events.append(self.events.get())
        final = next(e for e in events if e['event'] == 'settled')
        self.assertFalse(final['data']['busy'])
        self.assertEqual('aborted', final['data']['nodes'][0]['status'])
        class Failed(Echo):
            def complete(self, *args): raise ValueError('endpoint failed')
        self.app.session._provider = Failed()
        self.app.dispatch('turn', {'text':'try again'})
        self.app.worker.join(5)
        events = []
        while not self.events.empty(): events.append(self.events.get())
        self.assertTrue(any(e.get('data', {}).get('kind') == 'aborted' and 'endpoint failed' in e['data']['text'] for e in events))
    def test_configuration_never_returns_credentials(self):
        providers.remove_auth('ollama')
        state = self.app.dispatch('provider.save', {'provider':'openai','url':'https://example.com/v1','key':'synthetic-test-secret','models':'first, second'})
        config = self.app.dispatch('configuration', {})
        self.assertNotIn('synthetic-test-secret', json.dumps(config))
        self.assertTrue(state['configured'])
        self.assertEqual(state['active'], 'openai/first')
        self.app.dispatch('model', {'provider':'openai','model':'second'})
        self.assertEqual('openai/second', providers.active_model())
        with self.assertRaises(ValueError): self.app.dispatch('model', {'provider':'openai','model':'missing'})

    def test_key_validation_is_local_and_does_not_silently_normalize_credentials(self):
        before = providers.auth_file().read_bytes()
        fields = {'provider': 'deepseek', 'models': 'A'}
        with patch('socket.socket.connect', side_effect=AssertionError('Unexpected network access')):
            for key in ('', ' ', ' fixture', 'fixture ', 'fix ture', '"fixture"', "'fixture'",
                        '“fixture”', 'fix\\ture', 'fix\tture', 'fixture\n', '\rfixture', 'fix\x00ture',
                        'fix\x7fture', 'fix\u00a0ture', 'fix\u200bture', 'Bearer fixture'):
                with self.subTest(key=repr(key)):
                    with self.assertRaises(ValueError) as error:
                        self.app.dispatch('provider.save', {**fields, 'key': key})
                    self.assertNotIn('fixture', str(error.exception))
                    self.assertEqual(before, providers.auth_file().read_bytes())
            token = 'fixture-v1.A_B+/:=='
            self.app.dispatch('provider.save', {**fields, 'key': token})
            self.assertEqual(token, providers.auth()['providers']['deepseek']['api_key'])
            self.assertNotIn(token, json.dumps(self.app.configuration()))
            self.assertTrue(self.app.dispatch('provider.save', {'provider':'ollama', 'models':'fixture'})['configured'])

    def test_invalid_provider_input_never_overwrites_working_configuration(self):
        self.app.dispatch('provider.save', {'provider': 'deepseek', 'key': 'fixture-secret', 'models': 'A,B'})
        self.app.dispatch('model', {'provider': 'deepseek', 'model': 'A'})
        before = providers.auth_file().read_bytes()
        for fields in [
            {'key': '"fixture-secret"'}, {'key': 'bad\\key'}, {'key': 'a\x00b'}, {'key': '  '},
            {'url': 'https://example.invalid/"'}, {'models': 'A, "B"'}, {'models': 'A\\B'}, {'key': None},
        ]:
            with self.subTest(fields=list(fields)):
                with self.assertRaises(ValueError) as error:
                    self.app.dispatch('provider.save', {'provider': 'deepseek', 'models': 'A,B', **fields})
                self.assertNotIn('fixture-secret', str(error.exception))
                self.assertEqual(before, providers.auth_file().read_bytes())
        with self.assertRaises(ValueError):
            self.app.dispatch('catalog.save', {'provider': 'deepseek', 'models': ['bad"'], 'prices': {}})
        with self.assertRaises(ValueError):
            self.app.dispatch('provider.save', {'provider': 'openai', 'key': '  ', 'models': 'custom'})
        self.assertEqual(before, providers.auth_file().read_bytes())
        self.app.dispatch('provider.save', {'provider': 'deepseek', 'key': '', 'models': 'A B'})
        self.assertEqual(providers.auth()['providers']['deepseek']['api_key'], 'fixture-secret')
        restarted = Application(self.cwd, self.events.put)
        self.assertEqual(restarted.snapshot()['active'], 'deepseek/A')
        self.assertNotIn('fixture-secret', json.dumps(restarted.configuration()))

    def test_malformed_saved_key_cannot_be_reused_or_selected(self):
        providers.save_auth('deepseek', api_key='bad key', models=['A'])
        providers.use_model('deepseek', 'A')
        config = self.app.configuration()
        saved = next(p for p in config['providers'] if p['id'] == 'deepseek')
        self.assertFalse(saved['has_key'])
        self.assertFalse(saved['available'])
        self.assertFalse(self.app.snapshot()['configured'])
        fields = {'provider':'deepseek', 'models':'A'}
        with self.assertRaises(ValueError):
            self.app.dispatch('provider.save', {**fields, 'key':''})
        self.assertTrue(self.app.dispatch('provider.save', {**fields, 'key':'replacement'})['configured'])

    def test_unavailable_active_model_requires_explicit_reselection(self):
        self.turn()
        self.app.dispatch('provider.save', {'provider': 'deepseek', 'key': 'fixture', 'models': 'A,B'})
        self.app.dispatch('model', {'provider': 'deepseek', 'model': 'A'})
        state = self.app.dispatch('provider.save', {'provider': 'deepseek', 'models': 'B'})
        self.assertFalse(state['configured'])
        self.assertTrue(state['has_models'])
        self.assertEqual(state['status']['model'], '')
        self.assertEqual(self.app.configuration()['active'], '')
        for op in ('turn', 'retry'):
            with self.assertRaisesRegex(ValueError, '可用的模型'):
                self.app.dispatch(op, {'text': 'do not send'} if op == 'turn' else {})
        self.assertEqual(len(self.app.snapshot()['nodes']), 1)
        self.assertTrue(self.app.dispatch('model', {'provider': 'deepseek', 'model': 'B'})['configured'])
        state = self.app.dispatch('provider.remove', {'provider': 'deepseek'})
        self.assertFalse(state['configured'])
        self.assertFalse(self.app.dispatch('provider.save', {'provider':'ollama', 'models':'fixture'})['configured'])
        self.assertFalse(Application(self.cwd, self.events.put).snapshot()['configured'])
        self.assertEqual(self.app.configuration()['models'], [{'provider':'ollama', 'id':'fixture'}])
        self.assertEqual(self.app.dispatch('model', {'provider': 'ollama', 'model': 'fixture'})['active'], 'ollama/fixture')
        # Legacy entries can have a model list but no key.
        providers.save_auth('deepseek', models=['B'])
        providers.use_model('deepseek', 'B')
        self.assertFalse(self.app.snapshot()['configured'])
        self.assertFalse(next(p for p in self.app.configuration()['providers'] if p['id'] == 'deepseek')['available'])
        with self.assertRaises(ValueError):
            self.app.dispatch('model', {'provider': 'deepseek', 'model': 'B'})

    def test_catalog_changes_recheck_the_active_model(self):
        self.app.dispatch('provider.save', {'provider':'deepseek', 'key':'fixture', 'models':'other'})
        self.assertEqual(self.app.dispatch('provider.remove', {'provider':'deepseek'})['active'], 'ollama/fixture')
        state = self.app.dispatch('catalog.save', {'provider':'ollama', 'models':['different'], 'prices':{}})
        self.assertFalse(state['configured'])
        self.assertEqual(state['active'], '')
        self.assertTrue(state['has_models'])
        self.assertEqual(self.app.configuration()['models'], [{'provider':'ollama','id':'different'}])

    def test_stale_turn_and_retry_rejected_before_creating_a_node(self):
        state = self.turn()
        target = {'session': state['session'], 'leaf': state['leaf'], 'latest': state['latest_attempt']['id'],
                  'active': state['active']}
        before = self.app.session.log.path.read_bytes()
        for field in target:
            for op in ('turn', 'retry'):
                with self.subTest(field=field, op=op), self.assertRaisesRegex(ValueError, '会话状态已变化'):
                    self.app.dispatch(op, {'text': 'wrong destination'} if op == 'turn' else {}, {**target, field: 'stale'})
        self.assertEqual(before, self.app.session.log.path.read_bytes())
        self.assertFalse(self.app.session.busy)

    def test_multiple_tool_results_match_calls_in_history_and_detail(self):
        class Multiple(Echo):
            def complete(self, system, messages, cache_points):
                if any(block.get('type') == 'tool_result' for block in messages[-1]['content']):
                    return super().complete(system, messages, cache_points)
                return Reply(content=[{'type': 'tool_use', 'name': 'bash', 'id': i,
                                       'input': {'command': cmd}}
                                      for i, cmd in [('a', 'printf FIRST'), ('b', 'printf SECOND'), ('c', 'true')]],
                             stop_reason='tool_use', usage=Usage(output=10))

        self.app.session._provider = Multiple()
        state = self.turn('run three commands')
        content = state['history'][-1]['content']
        self.assertEqual([(part['kind'], part['text']) for part in content[:-1]], [
            ('cmd', 'printf FIRST'), ('out', 'FIRST'), ('cmd', 'printf SECOND'), ('out', 'SECOND'),
            ('cmd', 'true'), ('out', '(no output)')])
        self.assertEqual(self.app.dispatch('node', {'id': state['leaf']})['content'], content)
        self.assertEqual(Application(self.cwd, self.events.put).snapshot()['history'][-1]['content'], content)

    def test_reordered_and_missing_tool_results_do_not_shift_later_outputs(self):
        from types import SimpleNamespace
        from core_bridge import transcript

        def call(id):
            return {'type': 'tool_use', 'id': id, 'input': {'command': 'same'}}

        def output(id, text):
            return {'type': 'tool_result', 'tool_use_id': id, 'content': text}

        node = SimpleNamespace(payload=[
            {'role':'assistant', 'content':[call('a'), call('b'), call('c')]},
            {'role':'user', 'content':[output('c','third'), output('a','first')]},
            {'role':'assistant', 'content':[call('b'), call('d')]},
            {'role':'user', 'content':[output('b','fourth'), output('d','')]},
        ])
        self.assertEqual([p['text'] for p in transcript(node) if p['kind'] == 'out'],
                         ['first', None, 'third', 'fourth', ''])

    def test_non_utf8_tool_output_completes_and_survives_reload(self):
        raw = b'12345678901234567890123456\x82 ' + '正常文本'.encode()
        command = shlex.join([sys.executable, '-c', f"import os; os.write(1,{raw!r}); os.write(2,b'error\\xff')"])
        class Binary(Echo):
            calls = 0
            def complete(self, *args):
                self.calls += 1
                if self.calls == 1:
                    return Reply(content=[{'type':'tool_use','id':'binary','name':'bash','input':{'command':command}}], stop_reason='tool_use', usage=Usage(output=3))
                return super().complete(*args)
        self.app.session._provider = Binary()
        state = self.turn('read non-UTF-8 output')
        self.assertEqual('', state['turn_error'])
        output = next(item['text'] for item in state['history'][-1]['content'] if item['kind']=='out')
        self.assertIn('12345678901234567890123456\ufffd 正常文本', output)
        self.assertIn('error\ufffd', output)
        self.assertEqual(state['history'], Application(self.cwd,self.events.put).snapshot()['history'])
        state = self.turn('continue')
        self.assertEqual(2, len(state['history']))
        self.assertEqual('', state['turn_error'])
    def test_language_is_required_before_completing_onboarding(self):
        with self.assertRaises(ValueError):
            self.app.dispatch('preferences', {'language':'en','android_onboarding_complete':True})
        for invalid in ('fr', '', None):
            with self.assertRaises(ValueError):
                self.app.dispatch('preferences', {'language':invalid})
        with self.assertRaises(ValueError):
            self.app.dispatch('preferences', {'language':'en','android_language_confirmed':'yes'})
        with self.running_turn():
            before = self.app.session.log.path.read_bytes()
            self.app.dispatch('preferences', {'language':'en','android_language_confirmed':True,'android_onboarding_complete':False})
            self.app.dispatch('preferences', {'language':'en','android_onboarding_complete':True})
            self.assertEqual(before, self.app.session.log.path.read_bytes())
        saved = Application(self.cwd,self.events.put).snapshot()['preferences']
        self.assertEqual('en',saved['language'])
        self.assertTrue(saved['android_language_confirmed'] and saved['android_onboarding_complete'])

    def test_appearance_is_validated_saved_and_available_while_executing(self):
        with self.running_turn():
            self.app.dispatch('appearance', {'mode':'dark','color':'indigo'})
            self.assertEqual({'mode':'dark','color':'indigo'}, self.app.snapshot()['appearance'])
            with self.assertRaises(ValueError):
                self.app.dispatch('appearance', {'mode':'invalid','color':'clay'})
        restored = Application(self.cwd, self.events.put)
        self.assertEqual('indigo', restored.snapshot()['appearance']['color'])
    def test_node_details_and_navigation_leave_workspace_untouched(self):
        file = self.cwd / 'example.txt'
        file.write_text('before')
        root = self.turn()['leaf']
        class Write(Echo):
            calls = 0
            def complete(self, *args):
                self.calls += 1
                if self.calls == 1:
                    return Reply(content=[{'type':'tool_use','id':'t','name':'bash','input':{'command':"printf after > example.txt"}}], stop_reason='tool_use', usage=Usage(output=3))
                return super().complete(*args)
        self.app.session._provider = Write()
        last = self.turn('change file')['leaf']
        self.assertEqual('after', file.read_text())
        detail = self.app.dispatch('node', {'id':root})
        self.assertEqual(detail['content'], [{'kind': 'text', 'text': 'A useful answer.'}])
        self.assertNotIn('paths', detail)
        self.assertNotIn('has_snapshot', detail)
        with self.assertRaisesRegex(ValueError, '不支持的操作'):
            self.app.dispatch('rewind', {'id': root, 'mode': 'both'})
        self.assertEqual(last, self.app.snapshot()['leaf'])
        state = self.app.dispatch('go', {'id': root})
        self.assertEqual(root, state['leaf'])
        self.assertEqual(2, len(state['nodes']))
        self.assertEqual('after', file.read_text())
    def test_image_preview_is_scoped_to_frozen_request_without_leaking_conversion_notes(self):
        png = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFUlEQVR4nGM0S/RiYGBgYGBgYoABAA/6AOUTlqL+AAAAAElFTkSuQmCC'
        gif = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
        files = [{'name': '图片.png', 'data': png}, {'name': 'x"y.gif', 'data': gif},
                 {'name': 'notes.txt', 'data': 'aGVsbG8='}]
        descriptions = self.app.dispatch('attachments', {'attachments': files})
        self.assertTrue(descriptions[0]['thumbnail'].startswith('UklGR'))
        note = '<kaipi:attachment name="IMG_20261210_105033.jpg">JPEG → JPEG · 已缩放，长边 4096px 以内</kaipi:attachment>'
        answer = '冬日街景。\n\n' + note + '\n\n补充一点。'
        expected = '冬日街景。\n\n补充一点。'
        reply = Reply(content=[{'type': 'text', 'text': answer}], stop_reason='end_turn', usage=Usage(output=8))
        class StreamingImage(Echo):
            async def stream(self, system, messages, points, progress):
                for char in answer:
                    progress.delta(char)
                return reply
        self.app.session._provider = StreamingImage()
        with patch.object(self.app, 'publish', wraps=self.events.put) as publish:
            state = self.operation('turn', {'text': '请看这张图', 'attachments': files})
        events = [call.args[0]['data'] for call in publish.call_args_list]
        streamed = ''.join(event['text'] for event in events if event.get('kind') == 'text_delta')
        self.assertEqual(streamed, answer.replace(note, ''))
        self.assertIn(expected, [event['text'] for event in events if event.get('kind') == 'text'])
        self.assertEqual(state['nodes'][-1]['answer'], expected)
        turn = state['history'][-1]
        self.assertEqual(turn['content'], [{'kind': 'text', 'text': expected}])
        self.assertEqual(turn['files'], [{'kind': 'image', 'name': ''}, {'kind': 'image', 'name': 'x"y.gif'},
                                        {'kind': 'file', 'name': 'notes.txt'}])
        self.assertNotIn(png, json.dumps(state))
        self.assertIn(note, self.app.session.log.state.nodes[turn['id']].payload[-1]['content'][0]['text'])
        body = dict(id=turn['id'], session=state['session'], index=0)
        self.assertEqual(self.app.dispatch('attachment.preview', body), {'type': 'image/png', 'data': png})
        self.assertEqual(self.app.dispatch('attachment.preview', dict(body, thumbnail=True))['data'],
                         descriptions[0]['thumbnail'])
        for invalid in [dict(session='other'), dict(index=-1), dict(index=2), dict(index=3), dict(id='unknown')]:
            with self.assertRaises(ValueError):
                self.app.dispatch('attachment.preview', {**body, **invalid})
        self.assertEqual(self.retry()['history'][-1]['files'], turn['files'])

    def test_stream_does_not_hide_literal_attachment_examples_or_buffer_an_unclosed_note(self):
        from attachment_views import visible_delta

        def stream(text, step):
            parts, pending = [], ''
            for i in range(0, len(text), step):
                shown, pending = visible_delta(pending + text[i:i + step])
                self.assertLessEqual(len(pending), 1024)
                parts.append(shown)
            self.assertEqual(pending, '')
            return ''.join(parts)

        note = '<kaipi:attachment name="x\\"y.gif">GIF → PNG · 已转换</kaipi:attachment>'
        for step in (1, 4, 40, 200):
            self.assertEqual(stream('前' + note + '中' + note + '后', step), '前中后')
        for example in ['<kaipi:attachment>', '<kaipi:attachments>', '<kaipi:attachment other="name">']:
            self.assertEqual(stream(example + ' 后文', 1), example + ' 后文')
        incomplete = '<kaipi:attachment name="image">GIF → PNG ' + 'x' * 5000
        self.assertEqual(stream(incomplete, 4), incomplete)

    def test_plain_text_attachment_is_validated_and_frozen(self):
        import base64
        attachment = {'name':'notes.txt','data':base64.b64encode(b'project notes').decode()}
        description = self.app.dispatch('attachments', {'attachments':[attachment]})
        self.assertEqual('file', description[0]['kind'])
        self.app.dispatch('turn', {'text':'', 'attachments':[attachment]})
        self.app.worker.join(5)
        payload = self.app.session.log.state.nodes[self.app.session.leaf].payload
        self.assertIn('project notes', json.dumps(payload))
        with self.assertRaises(ValueError): self.app.dispatch('attachments', {'attachments':[attachment]*9})


class PipeTests(unittest.TestCase):
    def test_real_process_protocol_remains_valid_and_never_imports_cli(self):
        with tempfile.TemporaryDirectory() as temporary:
            env = dict(os.environ, XDG_CONFIG_HOME=temporary+'/config', XDG_CACHE_HOME=temporary+'/cache', PYTHONPATH=str(RUNTIME))
            child = subprocess.Popen([sys.executable, '-u', str(RUNTIME/'main.py')], cwd=temporary, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            try:
                ready = json.loads(child.stdout.readline())
                self.assertEqual('ready', ready['event'])
                for i, (op, body) in enumerate([('rename', {'name':'你好 Android'}), ('configuration', {}), ('state', {})]):
                    child.stdin.write(json.dumps({'id':str(i),'op':op,'body':body})+'\n'); child.stdin.flush()
                    response = json.loads(child.stdout.readline())
                    self.assertEqual(str(i), response['id'])
                    self.assertNotIn('error', response)
                self.assertEqual('你好 Android', response['result']['name'])
                child.stdin.write('{"op":"shutdown"}\n'); child.stdin.flush()
                child.wait(timeout=10)
                self.assertEqual(0, child.returncode, child.stderr.read())
                self.assertFalse((Path(temporary)/'.kaipi/lock.json').exists())
            finally:
                if child.poll() is None: child.kill(); child.wait()
                for stream in [child.stdin,child.stdout,child.stderr]: stream.close()
        result = subprocess.run([sys.executable, '-c', "import core_bridge,sys; assert not {'kaipi.cli','kaipi.tui','kaipi.server','kaipi.views','prompt_toolkit','typer'} & sys.modules.keys()"], env=dict(os.environ,PYTHONPATH=str(RUNTIME)), capture_output=True, text=True)
        self.assertEqual(0,result.returncode,result.stderr)


if __name__ == '__main__': unittest.main()
