"""Android data adapter: core owns all session rules; private pipes carry JSON lines.

Event callbacks only enqueue data, since core can hold its lock while emitting.
No terminal, CLI, browser server or rendering module is imported here.
"""
from __future__ import annotations

import json
import platform
import queue
import signal
import sys
import threading
from dataclasses import asdict
from pathlib import Path
from typing import Any

import attachment_views
import provider_settings
from kaipi import attachments, catalog, context, core, graph, providers, settings
from kaipi.i18n import tr
from kaipi.model import blocks, text_of
from kaipi.store import Log, list_sessions

PROTOCOL = 1
MAX_REQUEST = 56 * 1024 * 1024


def android_instructions(cwd: Path) -> str:
    api_level = getattr(sys, 'getandroidapilevel', None)
    if api_level is None:
        return ''
    return (
        f'You are running inside kaipi for Android, locally on an Android device '
        f'(API {api_level()}, {platform.machine()}).\n'
        'The bash tool runs Android /system/bin/sh. The app bundles python/python3 and git; '
        'other system utilities come from /system/bin. Do not assume GNU Bash, desktop package '
        'managers, system services, sudo or root privileges are available.\n'
        f'Workspace: {json.dumps(str(cwd.resolve()), ensure_ascii=False)}. '
        f'App HOME: {json.dumps(str(Path.home()), ensure_ascii=False)}.\n'
        'Filesystem access follows Android app permissions; network access depends on device '
        'connectivity. Determine command, file and network availability from actual tool results.\n'
        'For file deliverables, create the real files in the workspace and link to them in your reply '
        'using relative Markdown links, for example [Open page](./index.html). The Android app can '
        'preview workspace files and let the user share them or save copies to Downloads. '
        'HTML previews are offline: keep pages self-contained or use relative workspace resources, not external CDNs. '
        'Do not claim a file was saved to public Downloads unless a tool result confirms it.'
    )


def transcript(node: Any) -> list[dict[str, Any]]:
    result = []
    # A single assistant message can introduce multiple calls before any results.
    # Reserve each slot in display order. IDs may be reused in later steps.
    pending = {}
    for message in node.payload:
        if message['role'] == 'assistant':
            pending.clear()
        for block in blocks(message['content']):
            kind = block.get('type')
            if kind == 'text' and message['role'] == 'assistant':
                text = attachment_views.visible_reply(block['text'])
                if text:
                    result.append({'kind': 'text', 'text': text})
            elif kind == 'tool_use':
                result.append({'kind': 'cmd', 'text': str(block.get('input', {}).get('command', ''))})
                output = {'kind': 'out', 'text': None}
                result.append(output)
                if block.get('id'):
                    pending[block['id']] = output
            elif kind == 'tool_result':
                output = pending.pop(block.get('tool_use_id'), None)
                if output is not None:
                    output['text'] = text_of(block.get('content', ''))
    return result


class Application:
    def __init__(self, cwd: Path, publish: Any) -> None:
        self.app_instructions = android_instructions(cwd)
        # Resume always keeps core's frozen snapshot. Only a fresh workspace gets new facts.
        self.session = core.Session(cwd, app_instructions=self.app_instructions if not list_sessions(cwd) else None)
        self.publish = publish
        self.worker: threading.Thread | None = None
        self._summaries: dict[Path, tuple[tuple[int, ...], str, int]] = {}
        self.turn_error = ''
        self._pending_note = ''

    def event(self, event: core.Event) -> None:
        data = asdict(event)
        if event.kind == 'start':
            self.turn_error = ''
        if event.kind == 'error' or (event.kind == 'aborted' and event.text):
            # The Android composer sends messages literally and has no slash commands.
            if event.text.endswith(tr('上下文空间不足，请用 /compact 压缩历史、减少输入或切换更大窗口的模型')):
                data['text'] = '上下文空间不足。请缩短输入、从较早的节点继续，或切换到上下文窗口更大的模型。'
            self.turn_error = data['text']
        if event.kind == 'text_delta':
            data['text'], self._pending_note = attachment_views.visible_delta(self._pending_note + event.text)
            if not data['text']:
                return
        else:
            self._pending_note = ''
        if event.kind == 'text':
            data['text'] = attachment_views.visible_reply(event.text)
            if not data['text']:
                return
        self.publish({'event': 'turn', 'data': data})

    def turn_view(self, node: Any) -> dict[str, Any]:
        # Crash records can contain only a saved request. Let core filter its display text.
        shown = node.model_copy(update={'payload': [node.request.input]}) if not node.payload and node.request else node
        return {'id': node.id, 'parent_id': node.parent_id, 'label': self.session.log.state.label(node.id),
                'input': context.user_input(shown), 'status': node.status, 'content': transcript(node),
                'files': attachment_views.file_list(node),
                'attachments': context.has_attachments(shown), 'has_tools': bool(context.tool_calls(node)),
                'model': node.model, 'usage': node.usage.model_dump(),
                'cost': self.session.pricing.price(node.model).cost(node.usage)}

    def start_turn(self, text: str = '', *, explore: bool = False, retry: bool = False) -> dict[str, bool]:
        # These public core methods reserve execution before returning.
        worker = self.session.start_retry(self.event) if retry else self.session.start(text, self.event, explore=explore)

        def settled() -> None:
            worker.join()
            self.publish({'event': 'settled', 'data': self.snapshot()})

        self.worker = threading.Thread(target=settled, daemon=True)
        self.worker.start()
        return {'accepted': True}

    def session_list(self) -> list[dict[str, Any]]:
        """Build sidebar rows under the snapshot lock. Never cache a log or its payload."""
        current = self.session.log
        rows = []
        summaries = {}
        for path in reversed(list_sessions(self.session.cwd)):
            row = {'id': path.stem, 'current': path == current.path}
            if path == current.path:
                name, turns = core.session_title(current.state), len(current.state.nodes)
            else:
                try:
                    stat = path.stat()
                    revision = (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
                    cached = self._summaries.get(path)
                    if cached and cached[0] == revision:
                        _, name, turns = cached
                    else:
                        state = Log.open(path).state
                        name, turns = core.session_title(state), len(state.nodes)
                    summaries[path] = (revision, name, turns)
                except (OSError, ValueError, KeyError):
                    # A damaged inactive session must not block ready/settled for the active one.
                    rows.append({**row, 'name': path.stem, 'turns': 0, 'unavailable': True})
                    continue
            rows.append({**row, 'name': name, 'turns': turns})
        self._summaries = summaries
        return rows

    def snapshot(self) -> dict[str, Any]:
        s = self.session
        with s.lock:
            data = s.state()
            for row in data['nodes']:
                row['answer'] = attachment_views.visible_reply(row['answer'])
            state, leaf = s.log.state, s.leaf
            data['name'] = core.session_title(state)
            data['compacted'] = bool(s.checkpoints().active)
            data['history'] = [self.turn_view(n) for n in graph.lineage(state, leaf) if n.payload] if leaf else []
            latest = next(reversed(state.nodes.values()), None)
            data['latest_attempt'] = self.turn_view(latest) if latest else None
            data['sessions'] = self.session_list()
            models, active = provider_settings.available_models()
            data['active'] = active
            data['has_models'] = bool(models)
            data['configured'] = bool(active)
            if not active:
                data['status'].update(provider='', model='')
            data['turn_error'] = self.turn_error
            preferences = settings.read()
            data['appearance'] = preferences.get('appearance', {'mode': 'system', 'color': 'forest'})
            data['preferences'] = {key: preferences.get(key) for key in ('language', 'android_language_confirmed', 'android_onboarding_complete')}
            return data

    def configuration(self) -> dict[str, Any]:
        auth = providers.auth()
        pricing = self.session.pricing
        models, active = provider_settings.available_models(auth.get('providers', {}))
        available = {p for p, _ in models}
        return {
            'active': active,
            'models': [{'provider': p, 'id': m} for p, m in models],
            'providers': [
                {'id': name, 'url': auth.get('providers', {}).get(name, {}).get('base_url', preset.base_url) or ('https://api.anthropic.com' if name == 'anthropic' else ''),
                 'configured': bool(auth.get('providers', {}).get(name)),
                 'available': name in available,
                 'protocol': preset.api,
                 'has_key': provider_settings.valid_key(auth.get('providers', {}).get(name, {}).get('api_key', '')),
                 'needs_key': preset.needs_key,
                 'models': auth.get('providers', {}).get(name, {}).get('models', []),
                 'suggested': [key.removeprefix(f'{price.provider}/') for key, price in pricing.models.items()
                               if price.provider in {name, preset.model_catalog or name}
                               and key not in pricing.legacy_models]}
                for name, preset in providers.BUILTIN.items()
            ],
            'preferences': settings.read(),
        }

    def dispatch(self, op: str, body: dict[str, Any], expected: dict[str, Any] | None = None) -> Any:
        s = self.session
        if op == 'state':
            return self.snapshot()
        if op == 'configuration':
            return self.configuration()
        if op == 'preferences':
            language = body.get('language')
            if language not in ('zh', 'en'):
                raise ValueError('请选择简体中文或 English / Please choose a language')
            changes = {'language': language}
            for key in ('android_language_confirmed', 'android_onboarding_complete'):
                if key in body:
                    if not isinstance(body[key], bool):
                        raise ValueError('Invalid onboarding preference')
                    changes[key] = body[key]
            current = settings.read() | changes
            if current.get('android_onboarding_complete') and not current.get('android_language_confirmed'):
                raise ValueError('Please choose a language before continuing')
            settings.save(changes)
            return {key: current.get(key) for key in ('language', 'android_language_confirmed', 'android_onboarding_complete')}
        if op == 'appearance':
            if body.get('mode') not in ('system', 'light', 'dark') or body.get('color') not in ('forest', 'indigo', 'clay'):
                raise ValueError('无效的主题设置')
            settings.save({'appearance': {'mode': body['mode'], 'color': body['color']}})
            return body
        if op == 'stop':
            s.stop()
            return {'stopping': s.busy}
        if op in ('turn', 'retry'):
            s.require_idle()
            _, active = provider_settings.available_models()
            if not active:
                raise ValueError('请先选择可用的模型。')
            if expected is not None and expected != {
                'session': s.log.path.stem, 'leaf': s.leaf, 'active': active,
                'latest': next(reversed(s.log.state.nodes), None),
            }:
                raise ValueError('会话状态已变化，请重新确认。')
        if op == 'retry':
            if body:
                raise ValueError('重试上一轮不接受参数')
            return self.start_turn(retry=True)
        if op == 'turn':
            plain = str(body.get('text', ''))
            items = body.get('attachments', [])
            if not plain.strip() and items:
                plain = '请查看这些附件。'
            text = core.input_text(plain, items)
            if not text.strip() and not body.get('attachments'):
                raise ValueError('写下问题，再发送。')
            return self.start_turn(text, explore=bool(body.get('explore')))
        if op == 'node':
            with s.lock:
                node = s.log.state.nodes[s.resolve(str(body['id']))]
                return {'id': node.id, 'input': context.user_input(node), 'content': transcript(node),
                        'status': node.status, 'model': node.model,
                        'usage': node.usage.model_dump()}
        if op == 'preview':
            return s.preview(str(body['id']), [])
        if op == 'attachment.preview':
            return attachment_views.preview(s, body)
        if op == 'attachments':
            items = [attachments.Attachment.model_validate(item) for item in body['attachments']]
            attachments.validate(items)
            return [attachment_views.describe(item) for item in items]
        with s.lock:
            s.require_idle()
            if op == 'new':
                if self.app_instructions:
                    self.session = core.Session(s.cwd, new=True, app_instructions=self.app_instructions)
                else:
                    s.new()
                self.turn_error = ''
            elif op == 'resume':
                s.resume(str(body['id']))
                self.turn_error = ''
            elif op == 'rename':
                s.rename(str(body['name']))
            elif op == 'go':
                s.go(str(body['id']))
            elif op == 'pin':
                s.pin(str(body['id']))
            elif op in ('archive', 'restore'):
                s.set_status(str(body['id']), restore=op == 'restore')
            elif op == 'graft':
                depth = str(body.get('depth', 'leaf+summary'))
                if depth not in ('leaf', 'leaf+summary', 'branch'):
                    raise ValueError('无效的嫁接深度')
                s.graft(str(body['id']), depth, [])
            elif op == 'unstage':
                s.stage([e for e in s.pending if e.src_id != str(body['id'])])
            elif op == 'provider.save':
                provider_settings.save_connection(body)
                s.refresh_configuration()
            elif op == 'provider.remove':
                providers.remove_auth(str(body['provider']))
                s.refresh_configuration()
            elif op == 'model':
                pair = str(body['provider']), str(body['model'])
                provider_settings.check_models(pair[0], [pair[1]])
                if pair not in provider_settings.available_models()[0]:
                    raise ValueError('请先配置这个模型')
                providers.use_model(*pair)
                s.refresh_configuration()
            elif op == 'catalog.preview':
                name = str(body['provider'])
                saved = providers.auth().get('providers', {}).get(name, {}).get('models', [])
                prices, models = catalog.preview(name, saved)
                return {'provider': name, 'models': models,
                        'prices': {key: value.model_dump() for key, value in prices.items()}}
            elif op == 'catalog.save':
                from kaipi.ledger import Price
                name, models = str(body['provider']), list(body['models'])
                provider_settings.check_models(name, models)
                catalog.save(name, models,
                             {key: Price.model_validate(value) for key, value in body['prices'].items()})
                s.refresh_configuration()
            else:
                raise ValueError('不支持的操作')
        return self.snapshot()


def run(cwd: Path) -> None:
    protocol = sys.stdout
    sys.stdout = sys.stderr
    outgoing: queue.Queue[Any] = queue.Queue()

    def writer() -> None:
        while True:
            message = outgoing.get()
            try:
                if message is None:
                    return
                protocol.write(json.dumps(message, ensure_ascii=False) + '\n')
                protocol.flush()
            except (BrokenPipeError, OSError):
                return
            finally:
                outgoing.task_done()

    output = threading.Thread(target=writer, daemon=True)
    output.start()
    if core.lock_holder(cwd):
        outgoing.put({'event': 'fatal', 'error': '此工作目录已被另一个 kaipi 进程打开。'})
        outgoing.join()
        return
    core.set_lock(cwd, 'android')
    app = Application(cwd, outgoing.put)

    def stop(*_: Any) -> None:
        app.session.stop()
        raise SystemExit

    signal.signal(signal.SIGTERM, stop)
    try:
        outgoing.put({'event': 'ready', 'protocol': PROTOCOL, 'data': app.snapshot()})
        while True:
            line = sys.stdin.buffer.readline(MAX_REQUEST + 1)
            if not line:
                break
            request: dict[str, Any] = {}
            try:
                if len(line) > MAX_REQUEST:
                    raise ValueError('请求过大')
                request = json.loads(line)
                if not isinstance(request, dict):
                    request = {}
                    raise ValueError('无效请求')
                if request.get('op') == 'shutdown':
                    break
                result = app.dispatch(str(request.get('op', '')), request.get('body', {}), request.get('expected'))
                outgoing.put({'id': request.get('id'), 'result': result})
            except Exception as error:
                outgoing.put({'id': request.get('id'), 'error': providers.redact(str(error)),
                              'code': 'busy' if isinstance(error, core.BusyError) else 'invalid'})
    finally:
        app.session.stop()
        app.session.idle.wait(5)
        app.session.save()
        core.release_lock(cwd)
        outgoing.put(None)
        output.join(2)
