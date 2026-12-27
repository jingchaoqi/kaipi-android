"""Focused Android GUI/core smoke test with a verified local HTTPS model endpoint."""
import json
import os
from pathlib import Path
import runpy
import ssl
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

assert hasattr(sys, 'getandroidapilevel')
runpy.run_path(os.environ['KAIPI_TEST_ENTRY'], run_name='android_test')
import certifi
from core_bridge import Application
from kaipi import providers

assert os.environ['SSL_CERT_FILE'] == certifi.where()
print('PASS: Android GUI entry loads bundled CA certificates', flush=True)
requests = []

class Endpoint(BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        requests.append(body)
        if body['messages'][-1]['role'] != 'tool':
            message = {'role':'assistant', 'content':None, 'tool_calls':[{'id':'shell','type':'function','function':{'name':'bash','arguments':json.dumps({'command':"printf 'GUI_CORE_OK\\202'; printf '\\377' >&2"})}}]}
            data = json.dumps({'choices':[{'message':message,'finish_reason':'tool_calls'}],
                               'usage':{'prompt_tokens':30,'completion_tokens':5}}).encode()
            mime = 'application/json'
        else:
            packets = [
                {'choices':[{'delta':{'content':'ANDROID_'}}]},
                {'choices':[{'delta':{'content':'GUI_OK'},'finish_reason':'stop'}]},
                {'choices':[], 'usage':{'prompt_tokens':30,'completion_tokens':5}},
            ]
            data = (''.join(f'data: {json.dumps(p)}\n\n' for p in packets) + 'data: [DONE]\n\n').encode()
            mime = 'text/event-stream'
        self.send_response(200)
        self.send_header('Content-Type',mime)
        self.send_header('Content-Length',str(len(data)))
        self.end_headers(); self.wfile.write(data)

server = ThreadingHTTPServer(('127.0.0.1',0),Endpoint)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(Path(__file__).with_name('tls-cert.pem'),Path(__file__).with_name('tls-key.pem'))
server.socket = context.wrap_socket(server.socket,server_side=True)
threading.Thread(target=server.serve_forever,daemon=True).start()
try:
    # Loopback clients ignore environment CAs. Cover both construction and async requests.
    with tempfile.TemporaryDirectory() as temporary, patch('certifi.where', return_value=str(Path(__file__).with_name('tls-cert.pem'))):
        cwd = Path(temporary)
        os.environ['XDG_CONFIG_HOME'] = str(cwd / 'config')
        subprocess.run(['git','init','--template=','-q',str(cwd)],check=True)
        old_cwd = Path.cwd(); os.chdir(cwd)
        os.environ['KAIPI_ANDROID_GUI_TEST_KEY'] = 'local-test'
        cfg = providers.ProviderConfig(api='openai-chat',base_url=f'https://127.0.0.1:{server.server_port}/v1',api_key_env='KAIPI_ANDROID_GUI_TEST_KEY')
        model = providers.build('android-test/model',{'android-test':cfg})
        events = []
        app = Application(cwd,events.append)
        app.dispatch('provider.save', {'provider': 'ollama', 'models': 'fixture'})
        try:
            app.dispatch('provider.save', {'provider':'deepseek', 'models':'fixture', 'key':'"invalid"'})
            raise AssertionError('Pasted quotation marks were accepted')
        except ValueError:
            assert Application(cwd, events.append).snapshot()['active'] == 'ollama/fixture'
        print('PASS: invalid key rejected, saved configuration still loads', flush=True)
        app.session.rename('GUI smoke')
        app.session._provider = app.session._cheap = model
        # Use a real PNG so the device must load the packaged decoders before submission.
        png = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFUlEQVR4nGM0S/RiYGBgYGBgYoABAA/6AOUTlqL+AAAAAElFTkSuQmCC'
        files = [{'name':'图片.png', 'data':png}]
        [description] = app.dispatch('attachments', {'attachments':files})
        assert description['kind'] == 'image' and '3×2' in description['summary'], description
        # Some Pillow plugins defer a failed native import until their first use.
        from PIL import features
        from pillow_heif import libheif_info
        for feature in ('zlib', 'jpg', 'webp', 'littlecms2'):
            assert features.check(feature), feature
        assert 'libde265' in libheif_info()['decoders']
        app.dispatch('turn',{'text':'verify Android GUI adapter', 'attachments':files})
        app.worker.join(120)
        assert not app.worker.is_alive(), 'core turn did not settle'
        snapshot = app.snapshot()
        assert not snapshot['busy'] and snapshot['leaf'], [event for event in events if event.get('data', {}).get('kind') == 'error']
        assert snapshot['history'][-1]['content'][-1]['text'] == 'ANDROID_GUI_OK'
        assert all(request['stream'] for request in requests)
        assert [e['data']['text'] for e in events if e['data'].get('kind') == 'text_delta'] == ['ANDROID_', 'GUI_OK']
        assert app.dispatch('node', {'id':snapshot['leaf']})['content'] == snapshot['history'][-1]['content']
        assert any(item['kind']=='out' and 'GUI_CORE_OK\ufffd\n\ufffd' in item['text'] for item in snapshot['history'][-1]['content'])
        assert snapshot['history'][-1]['files'][0]['kind'] == 'image'
        assert png not in json.dumps(snapshot)
        which = dict(session=snapshot['session'], id=snapshot['leaf'], index=0)
        assert app.dispatch('attachment.preview', which) == {'type':'image/png', 'data':png}
        thumb = app.dispatch('attachment.preview', dict(which, thumbnail=True))
        assert thumb['type'] == 'image/webp' and thumb['data'] == description['thumbnail']
        print('PASS: native image thumbnail and saved preview', flush=True)
        assert len(requests)==2
        assert any(part.get('image_url', {}).get('url') == 'data:image/png;base64,' + png
                   for message in requests[0]['messages'] if isinstance(message['content'], list)
                   for part in message['content'])
        print('PASS: native PNG attachment validated and sent unchanged', flush=True)
        assert any(message['role']=='tool' for message in requests[-1]['messages'])
        print('PASS: Android adapter → core → verified HTTPS (JSON + SSE) → real shell → saved history',flush=True)
        original = snapshot['leaf']
        app.dispatch('retry',{})
        app.worker.join(120)
        assert not app.worker.is_alive(), 'retry did not settle'
        retried = app.snapshot()
        assert not retried['busy'] and retried['retryable']
        assert retried['leaf'] != original and retried['latest_attempt']['parent_id'] is None
        assert len(requests)==4 and requests[0]['messages']==requests[2]['messages']
        assert app.session.log.state.nodes[original].completed
        print('PASS: native retry restores original model request, preserves old attempt and handles non-UTF-8 output',flush=True)
        app.dispatch('appearance',{'mode':'dark','color':'indigo'})
        restored = Application(cwd,lambda event:None)
        assert restored.snapshot()['appearance']=={'mode':'dark','color':'indigo'}
        assert not {'kaipi.cli','kaipi.tui','kaipi.server','kaipi.views','prompt_toolkit','typer'} & sys.modules.keys()
        assert app.session.cursor_path.is_file()
        model.client.close(); os.chdir(old_cwd)
        print('PASS: persisted theme/cursor, independent core without interface imports',flush=True)
finally:
    server.shutdown(); server.server_close()
