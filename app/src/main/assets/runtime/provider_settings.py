"""Android form validation and model availability. Only Core persists configuration."""
from __future__ import annotations

from typing import Any

from kaipi import providers


def _safe_field(value: str) -> bool:
    return value.isprintable() and '"' not in value and '\\' not in value


def _check_field(value: str) -> None:
    # Reject ambiguous pasted strings before any Core write, including activation.
    if not _safe_field(value):
        raise ValueError('请移除双引号、反斜杠或不可见字符。')


def valid_key(key: str) -> bool:
    # Provider credentials become HTTP header values. Keep punctuation used
    # by opaque tokens, but reject whitespace, quotes and config escapes.
    return (isinstance(key, str) and bool(key) and key.isascii() and _safe_field(key)
            and not any(char in key for char in (" ", "'", "`")))


def _usable_key(name: str, key: str) -> bool:
    return valid_key(key) if key else not providers.BUILTIN[name].needs_key


def check_models(name: str, models: list[str]) -> None:
    if name not in providers.BUILTIN:
        raise ValueError('未知服务商')
    if not models or any(not isinstance(model, str) or not model.strip() for model in models):
        raise ValueError('至少填写一个模型 ID')
    for model in models:
        _check_field(model)


def save_connection(body: dict[str, Any]) -> None:
    name = str(body['provider'])
    if any(not isinstance(body.get(field, ''), str) for field in ('key', 'url', 'models')):
        raise ValueError('服务商配置需要填写文本。')
    url = body.get('url', '').strip()
    key = body.get('key', '')
    models = providers.parse_models(body.get('models', ''))
    check_models(name, models)
    if url:
        _check_field(url)
        if not url.startswith(('https://', 'http://')):
            raise ValueError('服务地址需要以 https:// 或 http:// 开头')
    saved = providers.auth().get('providers', {})
    # Only an actually empty field means "keep the saved key". Never trim a credential.
    effective = key or saved.get(name, {}).get('api_key', '')
    if not _usable_key(name, effective):
        if effective:
            raise ValueError('API key 不能包含空白、引号、反斜杠或不可见字符，请使用半角字符。')
        raise ValueError('请填写 API key')
    # Only the first connection may implicitly select a model. After removing
    # an active provider, editing another connection must not silently select it.
    first = not providers.active_model() and not _choices(saved)
    providers.save_auth(name, base_url=url, api_key=key, models=models)
    if first:
        providers.use_model(name, models[0])


def _choices(saved: dict[str, Any]) -> list[tuple[str, str]]:
    return [
        (name, model) for name, model in providers.configured_models()
        if name in providers.BUILTIN and model.strip() and _safe_field(model)
        and _usable_key(name, saved.get(name, {}).get('api_key', ''))
    ]


def available_models(saved: dict[str, Any] | None = None) -> tuple[list[tuple[str, str]], str]:
    """A saved connection may have lost its key or its selected model."""
    models = _choices(saved if saved is not None else providers.auth().get('providers', {}))
    active = providers.active_model()
    if not any(active == f'{name}/{model}' for name, model in models):
        active = ''
    return models, active
