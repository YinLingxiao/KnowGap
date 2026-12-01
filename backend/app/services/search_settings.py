"""Local search settings. Only public status is exposed through the API."""

import json
import os
import tempfile
from contextlib import suppress
from dataclasses import replace
from pathlib import Path
from threading import RLock
from urllib.parse import urlsplit

from fastapi import HTTPException

from app.config import Settings
from app.services.model_library import ModelLibrary
from app.services.search.core import PROVIDERS, ProviderConfig

MAX_KEY_LENGTH = 512
DEFAULT_ORDER = tuple(PROVIDERS)
LEGACY_ORDER = set(DEFAULT_ORDER) - {"deepseek"}


def clean_key(value) -> str:
    """去掉首尾空白并校验；空串表示清除。无效时抛 422，不在错误里带出密钥。"""
    if value is None:
        return ""
    if not isinstance(value, str):
        raise HTTPException(422, "搜索密钥必须是文本。")
    key = value.strip()
    if key and (len(key) > MAX_KEY_LENGTH or not key.isascii() or any(ord(c) < 33 or ord(c) == 127 for c in key)):
        raise HTTPException(422, "搜索密钥格式无效：只能包含英文、数字和常见符号，不能有空格或换行。")
    return key


def clean_base_url(value) -> str:
    if value is None or value == "":
        return ""
    detail = "SearXNG 地址必须是 HTTP 或 HTTPS 根地址，例如 http://127.0.0.1:8080。"
    if not isinstance(value, str):
        raise HTTPException(422, detail)
    address = value.strip()
    if not address or any(char.isspace() or ord(char) < 32 or char in "\\?#" for char in address):
        raise HTTPException(422, detail)
    try:
        parts = urlsplit(address)
        if (parts.scheme not in ("http", "https") or not parts.hostname or parts.path not in ("", "/")
                or "@" in parts.netloc or "%" in parts.netloc or parts.port == 0):
            raise ValueError
        if ":" not in parts.hostname and any(not (char.isalnum() or char in ".-_") for char in parts.hostname):
            raise ValueError
    except ValueError:
        raise HTTPException(422, detail) from None
    return address.rstrip("/")


def _order(value) -> tuple[str, ...]:
    if (not isinstance(value, list) or len(value) != len(DEFAULT_ORDER)
            or any(not isinstance(item, str) for item in value) or set(value) != set(DEFAULT_ORDER)):
        raise HTTPException(422, f"搜索优先级必须包含全部 {len(DEFAULT_ORDER)} 个搜索源，每家恰好一次。")
    return tuple(value)


def _stored_order(value) -> tuple[str, ...]:
    if (isinstance(value, list) and len(value) == len(LEGACY_ORDER)
            and all(isinstance(item, str) for item in value) and set(value) == LEGACY_ORDER):
        index = value.index("searxng") + 1
        return (*value[:index], "deepseek", *value[index:])
    try:
        return _order(value)
    except HTTPException:
        return DEFAULT_ORDER


def _stored_providers(data: dict) -> dict:
    providers = data.get("providers")
    return {key: value for key, value in providers.items() if isinstance(value, dict)} if isinstance(providers, dict) else {}


def _read_base_url(value) -> str:
    try:
        return clean_base_url(value)
    except HTTPException:
        return ""


class SearchSettings:
    def __init__(self, settings: Settings, path: Path | None = None, *, only: str | None = None,
                 model_library: ModelLibrary | None = None):
        self.path = path or settings.resolved_database_path().parent / "search-settings.json"
        self.settings = settings
        self.lock = RLock()
        self.only = only
        self.model_library = model_library

    def _read(self) -> dict:
        with self.lock:
            try:
                data = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return {}
            return data if isinstance(data, dict) else {}

    def saved_key(self, provider: str = "anysearch") -> str:
        data = self._read()
        return self._saved_key(provider, _stored_providers(data).get(provider, {}), data)

    @staticmethod
    def _saved_key(provider: str, stored: dict, data: dict) -> str:
        key = stored.get("api_key", data.get("anysearch_api_key") if provider == "anysearch" else None)
        try:
            return clean_key(key)
        except HTTPException:
            return ""

    def key(self) -> str:
        return next(config.api_key for config in self.configs() if config.id == "anysearch")

    def configs(self) -> tuple[ProviderConfig, ...]:
        data = self._read()
        order = _stored_order(data.get("order"))
        providers = _stored_providers(data)
        configs = []
        for provider in order:
            spec = PROVIDERS[provider]
            stored = providers.get(provider, {})
            env = getattr(self.settings, spec.env_field)
            if provider == "searxng":
                address = _read_base_url(stored.get("base_url")) or _read_base_url(env)
                config = ProviderConfig(provider, False, base_url=address or None)
            else:
                saved = self._saved_key(provider, stored, data)
                env_key = env.get_secret_value().strip()
                source = "saved" if saved else "environment" if env_key else "none"
                key = saved or env_key
                if not key and provider == "deepseek" and self.model_library is not None:
                    key = self.model_library.deepseek_search_key()
                    if key:
                        source = "model_library"
                config = ProviderConfig(provider, False, key, source)
            enabled = stored.get("enabled")
            default_enabled = config.configured and config.key_source != "model_library"
            configs.append(replace(config, enabled=enabled if isinstance(enabled, bool) else default_enabled))
        return tuple(configs)

    def available(self) -> tuple[ProviderConfig, ...]:
        return tuple(config for config in self.configs() if config.available and self.only in (None, config.id))

    def status(self) -> dict:
        configs = self.configs()
        anysearch = next(config for config in configs if config.id == "anysearch")
        return {
            "has_key": bool(anysearch.api_key), "source": anysearch.key_source,
            "providers": [
                {"id": config.id, "name": PROVIDERS[config.id].name, "enabled": config.enabled,
                 "needs_key": PROVIDERS[config.id].needs_key, "has_key": bool(config.api_key),
                 "key_source": config.key_source, "base_url": config.base_url}
                for config in configs
            ],
        }

    def save(self, body: dict) -> dict:
        order = _order(body["order"]) if "order" in body else None
        incoming = body.get("providers", {})
        if not isinstance(incoming, dict) or any(key not in PROVIDERS for key in incoming):
            raise HTTPException(422, "请提供有效的搜索源配置。")
        updates = {}
        if "anysearch_api_key" in body:
            updates["anysearch"] = {"api_key": clean_key(body["anysearch_api_key"])}
        for provider, values in incoming.items():
            if not isinstance(values, dict):
                raise HTTPException(422, "搜索源配置必须是 JSON 对象。")
            update = updates.setdefault(provider, {})
            if "enabled" in values:
                if not isinstance(values["enabled"], bool):
                    raise HTTPException(422, "搜索源启用状态必须是布尔值。")
                update["enabled"] = values["enabled"]
            if "api_key" in values:
                key = clean_key(values["api_key"])
                if key and provider == "searxng":
                    raise HTTPException(422, "SearXNG 无需搜索密钥。")
                update["api_key"] = key
            if "base_url" in values:
                if provider != "searxng":
                    raise HTTPException(422, "只有 SearXNG 支持设置搜索服务地址。")
                update["base_url"] = clean_base_url(values["base_url"])
        with self.lock:
            payload = self._read()
            providers = _stored_providers(payload)
            for provider, update in updates.items():
                stored = providers.setdefault(provider, {})
                for field, value in update.items():
                    if field == "api_key" and provider == "anysearch":
                        payload.pop("anysearch_api_key", None)
                    if value == "" and field in {"api_key", "base_url"}:
                        stored.pop(field, None)
                    else:
                        stored[field] = value
            if updates:
                payload["providers"] = providers
            if order is not None:
                payload["order"] = list(order)
            if updates or order is not None:
                self._write(payload)
            return self.status()

    def probe(self, body: dict) -> ProviderConfig:
        provider = body.get("provider", "anysearch")
        if not isinstance(provider, str) or provider not in PROVIDERS:
            raise HTTPException(422, "请选择要测试的有效搜索源。")
        spec = PROVIDERS[provider]
        config = next(config for config in self.configs() if config.id == provider)
        key = clean_key(body.get("api_key", body.get("anysearch_api_key") if provider == "anysearch" else None))
        if provider == "searxng":
            if key:
                raise HTTPException(422, "SearXNG 无需搜索密钥。")
            address = clean_base_url(body.get("base_url")) or config.base_url
            if not address:
                raise HTTPException(422, "请先填写 SearXNG 搜索服务地址。")
            return replace(config, base_url=address)
        if body.get("base_url") is not None:
            raise HTTPException(422, "只有 SearXNG 支持设置搜索服务地址。")
        key = key or config.api_key
        if spec.needs_key and not key:
            raise HTTPException(422, f"请先配置 {spec.name} 搜索密钥。")
        return replace(config, api_key=key)

    def _write(self, payload: dict) -> None:
        temporary = None
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd, temporary = tempfile.mkstemp(dir=self.path.parent, prefix=".search-settings-")
            with os.fdopen(fd, "w", encoding="utf-8") as output:
                json.dump(payload, output, ensure_ascii=False)
                output.flush()
                os.fsync(output.fileno())
            try:
                os.chmod(temporary, 0o600)
            except OSError:
                pass
            os.replace(temporary, self.path)
        except OSError:
            raise HTTPException(503, "搜索配置保存失败，请检查后端数据目录权限。") from None
        finally:
            if temporary:
                with suppress(OSError):
                    Path(temporary).unlink(missing_ok=True)


def settings_for(ctx) -> SearchSettings:
    store = getattr(ctx, "search_settings", None)
    return store if store is not None else SearchSettings(Settings())
