"""Android presentation of the attachment blocks frozen by kaipi."""
from __future__ import annotations

import base64
from io import BytesIO
import json
import re

from kaipi import attachments, context
from kaipi.model import blocks

# Model replies can echo the conversion note immediately after an image.
# Leave the actual log, user text, tool output and unrelated examples untouched.
_NOTE = re.compile(
    r'<kaipi:attachment\s+name="(?:[^"\\]|\\.)*">[A-Za-z0-9_+-]+\s*→\s*[^<\n]*</kaipi:attachment>'
)
_NOTE_TAG = '<kaipi:attachment'
_NOTE_LIMIT = 1024  # Bound temporary buffering even when a closing tag never arrives.


def visible_reply(text: str) -> str:
    if '<kaipi:attachment' not in text:
        return text
    clean = _NOTE.sub('', text)
    return re.sub(r'\n{3,}', '\n\n', clean).strip() if clean != text else text


def visible_delta(text: str) -> tuple[str, str]:
    """Delay only a possible conversion note, never a literal <kaipi:attachment>."""
    clean = _NOTE.sub('', text)
    pos = clean.rfind(_NOTE_TAG, -_NOTE_LIMIT)
    if pos >= 0:
        rest = clean[pos + len(_NOTE_TAG):]
        name = 'name="'
        field = rest.lstrip()
        if rest[:1].isspace() and (name.startswith(field) or field.startswith(name)):
            if '\n' not in field and '</kaipi:attachment>' not in field:
                return clean[:pos], clean[pos:]
    # An opening tag itself may be split across two model packets.
    pos = clean.rfind('<', -len(_NOTE_TAG))
    if pos >= 0 and _NOTE_TAG.startswith(clean[pos:]):
        return clean[:pos], clean[pos:]
    return clean, ''


def _entries(node):
    # Requests also survive aborted turns. Older logs may have just the payload.
    messages = [node.request.input] if node.request else node.payload
    entries = []
    for message in messages:
        if message['role'] != 'user':
            continue
        for block in blocks(message['content']):
            kind = block.get('type')
            if kind == 'image':
                entries.append(({'kind': 'image', 'name': ''}, block))
            elif kind == 'document':
                entries.append(({'kind': 'file', 'name': block.get('title', '')}, block))
            elif kind == 'text' and context.classify(block['text']) == 'attachment':
                # A converted image has a trailing name/summary block. Text files
                # are separate blocks whose contents start on the next line.
                tag = block['text']
                prefix = attachments.TAG + 'name='
                if not tag.startswith(prefix):
                    continue
                try:
                    name, end = json.JSONDecoder().raw_decode(tag, len(prefix))
                except ValueError:
                    continue
                if not isinstance(name, str):
                    continue
                if entries and entries[-1][0]['kind'] == 'image' and not tag.startswith('>\n', end):
                    entries[-1][0]['name'] = name
                else:
                    entries.append(({'kind': 'file', 'name': name}, block))
    return entries


def file_list(node):
    return [info for info, _ in _entries(node)]


def thumbnail(source):
    from PIL import Image

    with Image.open(BytesIO(base64.b64decode(source['data'], validate=True))) as image:
        image.thumbnail((288, 288))
        out = BytesIO()
        image.convert('RGBA' if image.has_transparency_data else 'RGB').save(out, 'WEBP', quality=82)
        return base64.b64encode(out.getvalue()).decode('ascii')


def describe(item):
    info = item.describe()
    if item.kind == 'image':
        try:
            info['thumbnail'] = thumbnail(item.block()['source'])
        except (OSError, ValueError):
            # A display-only failure must not reject an otherwise valid upload.
            pass
    return info


def preview(session, body):
    # Never accept a path or a URI. Resolve only a block in the active session.
    with session.lock:
        if body.get('session') != session.log.path.stem:
            raise ValueError('会话已切换')
        node = session.log.state.nodes.get(body.get('id'))
        index = body.get('index')
        entries = _entries(node) if node else []
        if type(index) is not int or not 0 <= index < len(entries):
            raise ValueError('找不到附件')
        info, block = entries[index]
    if info['kind'] != 'image':
        raise ValueError('无法预览这张图片')
    source = block['source']
    mime = source['media_type']
    if source.get('type') != 'base64' or mime not in ('image/png', 'image/jpeg', 'image/webp', 'image/gif'):
        raise ValueError('无法预览这张图片')
    if body.get('thumbnail'):
        return {'type': 'image/webp', 'data': thumbnail(source)}
    return {'type': mime, 'data': source['data']}
