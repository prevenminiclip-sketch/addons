"""Diagnostics support for the Stremio Stack integration."""

from __future__ import annotations

from dataclasses import asdict
import re
from typing import Any

from homeassistant.components.diagnostics import async_redact_data
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant

from .const import (
    CONF_AIOSTREAMS_URL,
    CONF_MOVY_URL,
    CONF_PROXY_URL,
    DOMAIN,
    redact_url_credentials,
)
from .coordinator import StremioStackCoordinator

TO_REDACT: set[str] = {
    "api_key",
    "api_password",
    "access_key",
    "authorization",
    "password",
    "proxy_password",
    "secret",
    "secret_key",
    "token",
}

_SENSITIVE_QS_RE = re.compile(
    r"([?&](?:api_password|password|token|key|k|secret|access_key)=)[^&\s]+",
    re.IGNORECASE,
)


def _scrub_error_text(value: Any) -> Any:
    """Recursively scrub query-string secrets from error strings in diagnostics."""
    if isinstance(value, str):
        return _SENSITIVE_QS_RE.sub(r"\1**REDACTED**", value)
    if isinstance(value, dict):
        return {k: _scrub_error_text(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_scrub_error_text(item) for item in value]
    return value


def _sanitize_entry_mapping(mapping: dict[str, Any]) -> dict[str, Any]:
    sanitized = dict(async_redact_data(mapping, TO_REDACT))
    for url_key in (CONF_PROXY_URL, CONF_AIOSTREAMS_URL, CONF_MOVY_URL):
        if url_key in sanitized and isinstance(sanitized[url_key], str):
            sanitized[url_key] = redact_url_credentials(sanitized[url_key])
    return sanitized


async def async_get_config_entry_diagnostics(
    hass: HomeAssistant, entry: ConfigEntry
) -> dict[str, Any]:
    """Return redacted diagnostics for a Stremio Stack config entry."""
    coordinator: StremioStackCoordinator | None = hass.data.get(DOMAIN, {}).get(
        entry.entry_id
    )

    snapshot_dict: dict[str, Any] | None = None
    if coordinator is not None and coordinator.data is not None:
        snapshot_dict = _scrub_error_text(
            async_redact_data(asdict(coordinator.data), TO_REDACT)
        )

    return {
        "entry": {
            "entry_id": entry.entry_id,
            "title": entry.title,
            "data": _sanitize_entry_mapping(dict(entry.data)),
            "options": _sanitize_entry_mapping(dict(entry.options)),
        },
        "last_update_success": (
            coordinator.last_update_success if coordinator is not None else None
        ),
        "snapshot": snapshot_dict,
    }
