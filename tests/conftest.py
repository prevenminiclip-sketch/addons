"""Test harness providing faithful Home Assistant & Voluptuous shims when HA is not installed.

If real `homeassistant` and `voluptuous` packages are installed (e.g. inside a Home Assistant
devcontainer), they are used directly. Otherwise, lightweight high-fidelity shims are registered
so the full integration (config flow, options flow, reconfigure flow, coordinator, sensors,
binary sensors, button, and diagnostics) runs cleanly with real `aiohttp` networking.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
from enum import StrEnum
import importlib.util
import pathlib
import sys
import types
from typing import Any, Callable, Generic, TypeVar

import aiohttp

ROOT_DIR = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))


def _install_voluptuous_shim() -> None:
    if importlib.util.find_spec("voluptuous") is not None:
        return

    vol = types.ModuleType("voluptuous")

    class Invalid(Exception):
        pass

    class _Marker:
        def __init__(
            self,
            schema: Any,
            default: Any = ...,
            description: dict[str, Any] | None = None,
        ) -> None:
            self.schema = schema
            self.default = default
            self.description = description

        def __hash__(self) -> int:
            return hash(self.schema)

        def __eq__(self, other: object) -> bool:
            if isinstance(other, _Marker):
                return self.schema == other.schema
            return self.schema == other

    class Required(_Marker):
        pass

    class Optional(_Marker):
        pass

    class Coerce:
        def __init__(self, target_type: type) -> None:
            self.target_type = target_type

        def __call__(self, value: Any) -> Any:
            if isinstance(value, bool) and self.target_type is int:
                raise Invalid("bool is not a valid int")
            try:
                return self.target_type(value)
            except (TypeError, ValueError) as err:
                raise Invalid(str(err)) from err

    class Range:
        def __init__(self, min: float | None = None, max: float | None = None) -> None:
            self.min = min
            self.max = max

        def __call__(self, value: Any) -> Any:
            if self.min is not None and value < self.min:
                raise Invalid(f"value {value} < min {self.min}")
            if self.max is not None and value > self.max:
                raise Invalid(f"value {value} > max {self.max}")
            return value

    class All:
        def __init__(self, *validators: Any) -> None:
            self.validators = validators

        def __call__(self, value: Any) -> Any:
            v = value
            for fn in self.validators:
                v = fn(v)
            return v

    class Schema:
        def __init__(self, schema: dict[Any, Any]) -> None:
            self.schema = schema

        def __call__(self, data: dict[str, Any]) -> dict[str, Any]:
            if not isinstance(data, dict):
                raise Invalid("Expected dict")
            out: dict[str, Any] = {}
            for marker, validator in self.schema.items():
                key = marker.schema if isinstance(marker, _Marker) else marker
                if key in data:
                    val = data[key]
                elif isinstance(marker, _Marker) and marker.default is not ...:
                    val = marker.default
                elif isinstance(marker, Required):
                    raise Invalid(f"Missing required key: {key}")
                else:
                    continue

                if isinstance(validator, type):
                    if not isinstance(val, validator):
                        raise Invalid(f"Expected {validator} for {key}, got {type(val)}")
                    out[key] = val
                elif callable(validator):
                    out[key] = validator(val)
                else:
                    out[key] = val
            return out

    vol.Invalid = Invalid  # type: ignore[attr-defined]
    vol.Required = Required  # type: ignore[attr-defined]
    vol.Optional = Optional  # type: ignore[attr-defined]
    vol.Coerce = Coerce  # type: ignore[attr-defined]
    vol.Range = Range  # type: ignore[attr-defined]
    vol.All = All  # type: ignore[attr-defined]
    vol.Schema = Schema  # type: ignore[attr-defined]
    sys.modules["voluptuous"] = vol


def _install_homeassistant_shim() -> None:
    if importlib.util.find_spec("homeassistant") is not None:
        return

    def make_pkg(name: str) -> types.ModuleType:
        mod = types.ModuleType(name)
        mod.__path__ = []  # type: ignore[attr-defined]
        sys.modules[name] = mod
        return mod

    def make_mod(name: str) -> types.ModuleType:
        mod = types.ModuleType(name)
        sys.modules[name] = mod
        return mod

    ha = make_pkg("homeassistant")
    ha_core = make_mod("homeassistant.core")
    ha_const = make_mod("homeassistant.const")
    ha_ce = make_mod("homeassistant.config_entries")
    ha_def = make_mod("homeassistant.data_entry_flow")
    ha_helpers = make_pkg("homeassistant.helpers")
    ha_aiohttp = make_mod("homeassistant.helpers.aiohttp_client")
    ha_devreg = make_mod("homeassistant.helpers.device_registry")
    ha_entplat = make_mod("homeassistant.helpers.entity_platform")
    ha_coord = make_mod("homeassistant.helpers.update_coordinator")
    ha_comps = make_pkg("homeassistant.components")
    ha_sensor = make_mod("homeassistant.components.sensor")
    ha_bsensor = make_mod("homeassistant.components.binary_sensor")
    ha_button = make_mod("homeassistant.components.button")
    ha_diag = make_mod("homeassistant.components.diagnostics")

    # homeassistant.const
    class EntityCategory(StrEnum):
        CONFIG = "config"
        DIAGNOSTIC = "diagnostic"

    class UnitOfDataRate(StrEnum):
        MEGABITS_PER_SECOND = "Mbit/s"

    class UnitOfInformation(StrEnum):
        MEGABYTES = "MB"
        GIGABYTES = "GB"

    class UnitOfTime(StrEnum):
        SECONDS = "s"

    ha_const.PERCENTAGE = "%"  # type: ignore[attr-defined]
    ha_const.EntityCategory = EntityCategory  # type: ignore[attr-defined]
    ha_const.UnitOfDataRate = UnitOfDataRate  # type: ignore[attr-defined]
    ha_const.UnitOfInformation = UnitOfInformation  # type: ignore[attr-defined]
    ha_const.UnitOfTime = UnitOfTime  # type: ignore[attr-defined]

    # homeassistant.data_entry_flow
    class AbortFlow(Exception):
        def __init__(self, reason: str) -> None:
            super().__init__(reason)
            self.reason = reason

    ha_def.FlowResult = dict[str, Any]  # type: ignore[attr-defined]
    ha_def.AbortFlow = AbortFlow  # type: ignore[attr-defined]

    # homeassistant.config_entries
    class ConfigEntry:
        def __init__(
            self,
            *,
            entry_id: str,
            domain: str,
            title: str,
            data: dict[str, Any],
            options: dict[str, Any] | None = None,
            unique_id: str | None = None,
        ) -> None:
            self.entry_id = entry_id
            self.domain = domain
            self.title = title
            self.data = dict(data)
            self.options = dict(options or {})
            self.unique_id = unique_id
            self._update_listeners: list[Callable[..., Any]] = []
            self._unload_callbacks: list[Callable[[], None]] = []

        def add_update_listener(self, listener: Callable[..., Any]) -> Callable[[], None]:
            self._update_listeners.append(listener)

            def _remove() -> None:
                if listener in self._update_listeners:
                    self._update_listeners.remove(listener)

            return _remove

        def async_on_unload(self, func: Callable[[], None]) -> None:
            self._unload_callbacks.append(func)

    class ConfigEntriesManager:
        def __init__(self, hass: Any) -> None:
            self._hass = hass
            self._entries: dict[str, ConfigEntry] = {}
            self.forwarded_platforms: dict[str, list[str]] = {}
            self.reloaded_entry_ids: list[str] = []

        def add_entry(self, entry: ConfigEntry) -> None:
            self._entries[entry.entry_id] = entry

        def async_entries(self, domain: str | None = None) -> list[ConfigEntry]:
            if domain is None:
                return list(self._entries.values())
            return [e for e in self._entries.values() if e.domain == domain]

        def async_get_entry(self, entry_id: str) -> ConfigEntry | None:
            return self._entries.get(entry_id)

        def async_update_entry(
            self,
            entry: ConfigEntry,
            *,
            title: Any = ...,
            unique_id: Any = ...,
            data: Any = ...,
            options: Any = ...,
        ) -> None:
            if title is not ...:
                entry.title = title
            if unique_id is not ...:
                entry.unique_id = unique_id
            if data is not ...:
                entry.data = dict(data)
            if options is not ...:
                entry.options = dict(options)

        async def async_forward_entry_setups(
            self, entry: ConfigEntry, platforms: tuple[str, ...] | list[str]
        ) -> None:
            self.forwarded_platforms[entry.entry_id] = list(platforms)

        async def async_unload_platforms(
            self, entry: ConfigEntry, platforms: tuple[str, ...] | list[str]
        ) -> bool:
            self.forwarded_platforms.pop(entry.entry_id, None)
            for cb in list(entry._unload_callbacks):
                cb()
            entry._unload_callbacks.clear()
            return True

        async def async_reload(self, entry_id: str) -> bool:
            self.reloaded_entry_ids.append(entry_id)
            return True

    class ConfigFlow:
        DOMAIN: str = ""

        def __init_subclass__(cls, domain: str | None = None, **kwargs: Any) -> None:
            super().__init_subclass__(**kwargs)
            if domain is not None:
                cls.DOMAIN = domain

        def __init__(self) -> None:
            self.hass: Any = None
            self.context: dict[str, Any] = {}
            self._unique_id: str | None = None

        async def async_set_unique_id(self, unique_id: str | None) -> None:
            self._unique_id = unique_id

        def _async_current_entries(self) -> list[ConfigEntry]:
            if self.hass is None:
                return []
            return self.hass.config_entries.async_entries(self.DOMAIN)

        def _abort_if_unique_id_configured(self) -> None:
            if self._unique_id is None:
                return
            for entry in self._async_current_entries():
                if entry.unique_id == self._unique_id:
                    raise AbortFlow("already_configured")

        def _get_reconfigure_entry(self) -> ConfigEntry | None:
            entry_id = self.context.get("entry_id")
            if self.hass is None or not entry_id:
                return None
            return self.hass.config_entries.async_get_entry(entry_id)

        def async_create_entry(
            self, *, title: str, data: dict[str, Any]
        ) -> dict[str, Any]:
            return {
                "type": "create_entry",
                "title": title,
                "data": data,
                "unique_id": self._unique_id,
            }

        def async_show_form(
            self,
            *,
            step_id: str,
            data_schema: Any = None,
            errors: dict[str, str] | None = None,
        ) -> dict[str, Any]:
            return {
                "type": "form",
                "step_id": step_id,
                "data_schema": data_schema,
                "errors": dict(errors or {}),
            }

        def async_abort(self, *, reason: str) -> dict[str, Any]:
            return {"type": "abort", "reason": reason}

    class OptionsFlow:
        """Matches HA 2025.12+ strictness: config_entry is a read-only property."""

        _ha_injected_entry: ConfigEntry | None = None

        @property
        def config_entry(self) -> ConfigEntry:
            if self._ha_injected_entry is None:
                raise AttributeError("config_entry is read-only and unset")
            return self._ha_injected_entry

        def async_create_entry(
            self, *, title: str, data: dict[str, Any]
        ) -> dict[str, Any]:
            return {"type": "create_entry", "title": title, "data": data}

        def async_show_form(
            self,
            *,
            step_id: str,
            data_schema: Any = None,
            errors: dict[str, str] | None = None,
        ) -> dict[str, Any]:
            return {
                "type": "form",
                "step_id": step_id,
                "data_schema": data_schema,
                "errors": dict(errors or {}),
            }

    ha_ce.ConfigEntry = ConfigEntry  # type: ignore[attr-defined]
    ha_ce.ConfigFlow = ConfigFlow  # type: ignore[attr-defined]
    ha_ce.OptionsFlow = OptionsFlow  # type: ignore[attr-defined]
    ha.config_entries = ha_ce  # type: ignore[attr-defined]

    # homeassistant.core
    class HomeAssistant:
        def __init__(self, session: aiohttp.ClientSession | None = None) -> None:
            self.data: dict[str, Any] = {}
            self.config_entries = ConfigEntriesManager(self)
            self._test_session = session
            self.requested_verify_ssl: list[bool] = []

    def callback(func: Callable[..., Any]) -> Callable[..., Any]:
        return func

    ha_core.HomeAssistant = HomeAssistant  # type: ignore[attr-defined]
    ha_core.callback = callback  # type: ignore[attr-defined]

    # homeassistant.helpers.aiohttp_client
    def async_get_clientsession(
        hass: HomeAssistant, verify_ssl: bool = True
    ) -> aiohttp.ClientSession:
        hass.requested_verify_ssl.append(verify_ssl)
        if hass._test_session is None:
            raise RuntimeError("Test HomeAssistant requires an aiohttp.ClientSession")
        return hass._test_session

    ha_aiohttp.async_get_clientsession = async_get_clientsession  # type: ignore[attr-defined]

    # homeassistant.helpers.device_registry
    class DeviceInfo(dict):
        def __init__(self, **kwargs: Any) -> None:
            super().__init__(**kwargs)

    ha_devreg.DeviceInfo = DeviceInfo  # type: ignore[attr-defined]

    # homeassistant.helpers.entity_platform
    ha_entplat.AddEntitiesCallback = Callable[[Any], None]  # type: ignore[attr-defined]

    # homeassistant.helpers.update_coordinator
    _T = TypeVar("_T")

    class UpdateFailed(Exception):
        pass

    class DataUpdateCoordinator(Generic[_T]):
        def __init__(
            self,
            hass: HomeAssistant,
            logger: Any,
            *,
            name: str,
            update_interval: timedelta | None = None,
        ) -> None:
            self.hass = hass
            self.logger = logger
            self.name = name
            self.update_interval = update_interval
            self.data: _T | None = None
            self.last_update_success: bool = True
            self.refresh_count: int = 0

        async def _async_update_data(self) -> _T:
            raise NotImplementedError

        async def async_refresh(self) -> None:
            self.refresh_count += 1
            try:
                self.data = await self._async_update_data()
                self.last_update_success = True
            except Exception:  # noqa: BLE001
                self.last_update_success = False

        async def async_config_entry_first_refresh(self) -> None:
            await self.async_refresh()

        async def async_request_refresh(self) -> None:
            await self.async_refresh()

    class CoordinatorEntity(Generic[_T]):
        _attr_has_entity_name: bool = False
        _attr_unique_id: str | None = None
        _attr_device_info: Any = None

        def __init__(self, coordinator: _T) -> None:
            self.coordinator = coordinator

        @property
        def available(self) -> bool:
            return bool(getattr(self.coordinator, "last_update_success", False))

        @property
        def unique_id(self) -> str | None:
            return self._attr_unique_id

        @property
        def device_info(self) -> Any:
            return self._attr_device_info

    ha_coord.DataUpdateCoordinator = DataUpdateCoordinator  # type: ignore[attr-defined]
    ha_coord.CoordinatorEntity = CoordinatorEntity  # type: ignore[attr-defined]
    ha_coord.UpdateFailed = UpdateFailed  # type: ignore[attr-defined]

    # homeassistant.components.sensor
    class SensorDeviceClass(StrEnum):
        DATA_RATE = "data_rate"
        DATA_SIZE = "data_size"
        DURATION = "duration"

    class SensorStateClass(StrEnum):
        MEASUREMENT = "measurement"
        TOTAL_INCREASING = "total_increasing"

    @dataclass(frozen=True, kw_only=True)
    class SensorEntityDescription:
        key: str
        translation_key: str | None = None
        icon: str | None = None
        device_class: SensorDeviceClass | None = None
        state_class: SensorStateClass | None = None
        native_unit_of_measurement: str | None = None
        suggested_display_precision: int | None = None
        entity_category: EntityCategory | None = None

    class SensorEntity:
        pass

    ha_sensor.SensorDeviceClass = SensorDeviceClass  # type: ignore[attr-defined]
    ha_sensor.SensorStateClass = SensorStateClass  # type: ignore[attr-defined]
    ha_sensor.SensorEntityDescription = SensorEntityDescription  # type: ignore[attr-defined]
    ha_sensor.SensorEntity = SensorEntity  # type: ignore[attr-defined]

    # homeassistant.components.binary_sensor
    class BinarySensorDeviceClass(StrEnum):
        CONNECTIVITY = "connectivity"
        PROBLEM = "problem"
        RUNNING = "running"

    @dataclass(frozen=True, kw_only=True)
    class BinarySensorEntityDescription:
        key: str
        translation_key: str | None = None
        icon: str | None = None
        device_class: BinarySensorDeviceClass | None = None
        entity_category: EntityCategory | None = None

    class BinarySensorEntity:
        pass

    ha_bsensor.BinarySensorDeviceClass = BinarySensorDeviceClass  # type: ignore[attr-defined]
    ha_bsensor.BinarySensorEntityDescription = BinarySensorEntityDescription  # type: ignore[attr-defined]
    ha_bsensor.BinarySensorEntity = BinarySensorEntity  # type: ignore[attr-defined]

    # homeassistant.components.button
    @dataclass(frozen=True, kw_only=True)
    class ButtonEntityDescription:
        key: str
        translation_key: str | None = None
        icon: str | None = None
        entity_category: EntityCategory | None = None

    class ButtonEntity:
        pass

    ha_button.ButtonEntityDescription = ButtonEntityDescription  # type: ignore[attr-defined]
    ha_button.ButtonEntity = ButtonEntity  # type: ignore[attr-defined]

    # homeassistant.components.diagnostics
    def async_redact_data(data: Any, to_redact: set[str] | list[str]) -> Any:
        lower_keys = {k.lower() for k in to_redact}
        if isinstance(data, dict):
            return {
                k: "**REDACTED**"
                if isinstance(k, str) and k.lower() in lower_keys
                else async_redact_data(v, to_redact)
                for k, v in data.items()
            }
        if isinstance(data, list):
            return [async_redact_data(item, to_redact) for item in data]
        if isinstance(data, tuple):
            return [async_redact_data(item, to_redact) for item in data]
        return data

    ha_diag.async_redact_data = async_redact_data  # type: ignore[attr-defined]


_install_voluptuous_shim()
_install_homeassistant_shim()
