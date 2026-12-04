"""Config flow and options flow for the Stremio Stack integration."""

from __future__ import annotations

import logging
from typing import Any

import voluptuous as vol

from homeassistant import config_entries
from homeassistant.core import callback
from homeassistant.data_entry_flow import FlowResult
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .api import (
    StremioStackApiClient,
    StremioStackConnectionError,
    StremioStackInvalidResponseError,
    StremioStackTimeoutError,
)
from .const import (
    CONF_AIOSTREAMS_URL,
    CONF_MOVY_URL,
    CONF_NAME,
    CONF_PROXY_URL,
    CONF_SCAN_INTERVAL,
    CONF_VERIFY_SSL,
    DEFAULT_NAME,
    DEFAULT_SCAN_INTERVAL,
    DEFAULT_VERIFY_SSL,
    DOMAIN,
    MAX_SCAN_INTERVAL,
    MIN_SCAN_INTERVAL,
    normalize_url,
)
from .coordinator import get_entry_config

_LOGGER = logging.getLogger(__name__)


def _validate_optional_url(raw: Any, field_name: str, errors: dict[str, str]) -> str:
    """Validate and normalize an optional URL string; returns '' when blank."""
    if raw is None:
        return ""
    text = str(raw).strip()
    if not text:
        return ""
    try:
        return normalize_url(text)
    except ValueError:
        errors[field_name] = "invalid_url"
        return ""


def _validate_scan_interval(raw: Any, errors: dict[str, str]) -> int:
    """Validate polling interval in seconds."""
    if isinstance(raw, bool):
        errors[CONF_SCAN_INTERVAL] = "invalid_scan_interval"
        return DEFAULT_SCAN_INTERVAL
    try:
        val = int(raw)
    except (TypeError, ValueError):
        errors[CONF_SCAN_INTERVAL] = "invalid_scan_interval"
        return DEFAULT_SCAN_INTERVAL
    if val < MIN_SCAN_INTERVAL or val > MAX_SCAN_INTERVAL:
        errors[CONF_SCAN_INTERVAL] = "invalid_scan_interval"
        return DEFAULT_SCAN_INTERVAL
    return val


def _build_user_schema(defaults: dict[str, Any] | None = None) -> vol.Schema:
    d = defaults or {}
    return vol.Schema(
        {
            vol.Required(CONF_NAME, default=d.get(CONF_NAME, DEFAULT_NAME)): str,
            vol.Required(CONF_PROXY_URL, default=d.get(CONF_PROXY_URL, "")): str,
            vol.Optional(
                CONF_AIOSTREAMS_URL,
                description={"suggested_value": d.get(CONF_AIOSTREAMS_URL, "")},
            ): str,
            vol.Optional(
                CONF_MOVY_URL,
                description={"suggested_value": d.get(CONF_MOVY_URL, "")},
            ): str,
            vol.Required(
                CONF_SCAN_INTERVAL,
                default=d.get(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL),
            ): vol.All(
                vol.Coerce(int),
                vol.Range(min=MIN_SCAN_INTERVAL, max=MAX_SCAN_INTERVAL),
            ),
            vol.Required(
                CONF_VERIFY_SSL,
                default=d.get(CONF_VERIFY_SSL, DEFAULT_VERIFY_SSL),
            ): bool,
        }
    )


class StremioStackConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Handle a config flow for Stremio Stack."""

    VERSION = 1
    MINOR_VERSION = 1

    async def _async_validate_input(
        self, user_input: dict[str, Any]
    ) -> tuple[dict[str, Any] | None, dict[str, str]]:
        """Validate user/reconfigure form input and live proxy connectivity."""
        errors: dict[str, str] = {}

        name = str(user_input.get(CONF_NAME, DEFAULT_NAME) or "").strip() or DEFAULT_NAME

        try:
            proxy_url = normalize_url(user_input.get(CONF_PROXY_URL))
        except ValueError:
            errors[CONF_PROXY_URL] = "invalid_url"
            proxy_url = ""

        aiostreams_url = _validate_optional_url(
            user_input.get(CONF_AIOSTREAMS_URL), CONF_AIOSTREAMS_URL, errors
        )
        movy_url = _validate_optional_url(
            user_input.get(CONF_MOVY_URL), CONF_MOVY_URL, errors
        )
        scan_interval = _validate_scan_interval(
            user_input.get(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL), errors
        )
        verify_ssl = bool(user_input.get(CONF_VERIFY_SSL, DEFAULT_VERIFY_SSL))

        if errors:
            return None, errors

        session = async_get_clientsession(self.hass, verify_ssl=verify_ssl)
        client = StremioStackApiClient(
            session=session,
            proxy_url=proxy_url,
            aiostreams_url=aiostreams_url or None,
            movy_url=movy_url or None,
            verify_ssl=verify_ssl,
        )

        try:
            await client.async_validate_proxy()
        except StremioStackTimeoutError:
            errors["base"] = "timeout"
        except StremioStackConnectionError:
            errors["base"] = "cannot_connect"
        except StremioStackInvalidResponseError:
            errors["base"] = "invalid_response"
        except Exception:  # noqa: BLE001
            _LOGGER.exception("Unexpected error validating Stremio Stack proxy")
            errors["base"] = "unknown"

        if errors:
            return None, errors

        validated = {
            CONF_NAME: name,
            CONF_PROXY_URL: proxy_url,
            CONF_AIOSTREAMS_URL: aiostreams_url,
            CONF_MOVY_URL: movy_url,
            CONF_SCAN_INTERVAL: scan_interval,
            CONF_VERIFY_SSL: verify_ssl,
        }
        return validated, {}

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> FlowResult:
        """Handle the initial configuration step."""
        errors: dict[str, str] = {}

        if user_input is not None:
            validated, errors = await self._async_validate_input(user_input)
            if validated is not None:
                await self.async_set_unique_id(validated[CONF_PROXY_URL].lower())
                self._abort_if_unique_id_configured()
                return self.async_create_entry(
                    title=validated[CONF_NAME],
                    data=validated,
                )

        return self.async_show_form(
            step_id="user",
            data_schema=_build_user_schema(user_input),
            errors=errors,
        )

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> FlowResult:
        """Handle reconfiguration of an existing entry (including proxy URL)."""
        entry: config_entries.ConfigEntry | None = None
        if hasattr(self, "_get_reconfigure_entry"):
            entry = self._get_reconfigure_entry()
        elif "entry_id" in self.context:
            entry = self.hass.config_entries.async_get_entry(self.context["entry_id"])

        if entry is None:
            return self.async_abort(reason="reconfigure_failed")

        current_cfg = get_entry_config(entry)
        defaults = {
            CONF_NAME: current_cfg.name,
            CONF_PROXY_URL: current_cfg.proxy_url,
            CONF_AIOSTREAMS_URL: current_cfg.aiostreams_url or "",
            CONF_MOVY_URL: current_cfg.movy_url or "",
            CONF_SCAN_INTERVAL: current_cfg.scan_interval,
            CONF_VERIFY_SSL: current_cfg.verify_ssl,
        }

        errors: dict[str, str] = {}
        if user_input is not None:
            validated, errors = await self._async_validate_input(user_input)
            if validated is not None:
                new_unique_id = validated[CONF_PROXY_URL].lower()
                for existing in self._async_current_entries():
                    if (
                        existing.entry_id != entry.entry_id
                        and existing.unique_id == new_unique_id
                    ):
                        return self.async_abort(reason="already_configured")

                self.hass.config_entries.async_update_entry(
                    entry,
                    title=validated[CONF_NAME],
                    unique_id=new_unique_id,
                    data=validated,
                    options={},
                )
                await self.hass.config_entries.async_reload(entry.entry_id)
                return self.async_abort(reason="reconfigure_successful")

        return self.async_show_form(
            step_id="reconfigure",
            data_schema=_build_user_schema(user_input or defaults),
            errors=errors,
        )

    @staticmethod
    @callback
    def async_get_options_flow(
        config_entry: config_entries.ConfigEntry,
    ) -> StremioStackOptionsFlowHandler:
        """Return the options flow handler."""
        return StremioStackOptionsFlowHandler(config_entry)


class StremioStackOptionsFlowHandler(config_entries.OptionsFlow):
    """Handle Stremio Stack options (URLs, scan interval, SSL verification)."""

    def __init__(
        self, config_entry: config_entries.ConfigEntry | None = None
    ) -> None:
        """Initialize without assigning to read-only self.config_entry."""
        self._config_entry = config_entry

    @property
    def _entry(self) -> config_entries.ConfigEntry:
        """Return the active ConfigEntry across HA 2024.1 through 2026.x."""
        if self._config_entry is not None:
            return self._config_entry
        return self.config_entry

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> FlowResult:
        """Manage integration options."""
        cfg = get_entry_config(self._entry)
        errors: dict[str, str] = {}

        if user_input is not None:
            aiostreams_url = _validate_optional_url(
                user_input.get(CONF_AIOSTREAMS_URL), CONF_AIOSTREAMS_URL, errors
            )
            movy_url = _validate_optional_url(
                user_input.get(CONF_MOVY_URL), CONF_MOVY_URL, errors
            )
            scan_interval = _validate_scan_interval(
                user_input.get(CONF_SCAN_INTERVAL, cfg.scan_interval), errors
            )
            verify_ssl = bool(user_input.get(CONF_VERIFY_SSL, cfg.verify_ssl))

            if not errors:
                return self.async_create_entry(
                    title="",
                    data={
                        CONF_AIOSTREAMS_URL: aiostreams_url,
                        CONF_MOVY_URL: movy_url,
                        CONF_SCAN_INTERVAL: scan_interval,
                        CONF_VERIFY_SSL: verify_ssl,
                    },
                )

        suggested_aio = (
            user_input.get(CONF_AIOSTREAMS_URL, "")
            if user_input is not None
            else (cfg.aiostreams_url or "")
        )
        suggested_movy = (
            user_input.get(CONF_MOVY_URL, "")
            if user_input is not None
            else (cfg.movy_url or "")
        )
        current_interval = (
            user_input.get(CONF_SCAN_INTERVAL, cfg.scan_interval)
            if user_input is not None
            else cfg.scan_interval
        )
        current_ssl = (
            user_input.get(CONF_VERIFY_SSL, cfg.verify_ssl)
            if user_input is not None
            else cfg.verify_ssl
        )

        schema = vol.Schema(
            {
                vol.Optional(
                    CONF_AIOSTREAMS_URL,
                    description={"suggested_value": suggested_aio},
                ): str,
                vol.Optional(
                    CONF_MOVY_URL,
                    description={"suggested_value": suggested_movy},
                ): str,
                vol.Required(
                    CONF_SCAN_INTERVAL,
                    default=current_interval,
                ): vol.All(
                    vol.Coerce(int),
                    vol.Range(min=MIN_SCAN_INTERVAL, max=MAX_SCAN_INTERVAL),
                ),
                vol.Required(
                    CONF_VERIFY_SSL,
                    default=current_ssl,
                ): bool,
            }
        )

        return self.async_show_form(
            step_id="init",
            data_schema=schema,
            errors=errors,
        )
