"""Binary sensor platform for the Stremio Stack integration."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
    BinarySensorEntityDescription,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .api import ServiceHealth, StremioStackSnapshot
from .const import DOMAIN
from .coordinator import StremioStackCoordinator


@dataclass(frozen=True, kw_only=True)
class StremioStackBinarySensorEntityDescription(BinarySensorEntityDescription):
    """Describe a Stremio Stack binary sensor entity."""

    is_on_fn: Callable[[StremioStackSnapshot], bool]
    requires_proxy_online: bool = True
    attrs_fn: Callable[[StremioStackSnapshot], dict[str, Any]] | None = None


def _health_attrs(health: ServiceHealth | None) -> dict[str, Any]:
    if health is None:
        return {}
    attrs: dict[str, Any] = {}
    if health.latency_ms is not None:
        attrs["latency_ms"] = health.latency_ms
    if health.version is not None:
        attrs["version"] = health.version
    if health.error is not None:
        attrs["last_error"] = health.error
    return attrs


STREAMING_DESCRIPTION = StremioStackBinarySensorEntityDescription(
    key="streaming",
    translation_key="streaming",
    icon="mdi:play-circle-outline",
    device_class=BinarySensorDeviceClass.RUNNING,
    requires_proxy_online=True,
    is_on_fn=lambda data: data.is_streaming,
    attrs_fn=lambda data: {
        "active_streams": data.active_stream_count,
        "now_playing": data.now_playing_state,
    },
)

PROXY_ONLINE_DESCRIPTION = StremioStackBinarySensorEntityDescription(
    key="proxy_online",
    translation_key="proxy_online",
    device_class=BinarySensorDeviceClass.CONNECTIVITY,
    entity_category=EntityCategory.DIAGNOSTIC,
    requires_proxy_online=False,
    is_on_fn=lambda data: data.proxy_online,
    attrs_fn=lambda data: _health_attrs(data.proxy),
)

AIOSTREAMS_ONLINE_DESCRIPTION = StremioStackBinarySensorEntityDescription(
    key="aiostreams_online",
    translation_key="aiostreams_online",
    device_class=BinarySensorDeviceClass.CONNECTIVITY,
    entity_category=EntityCategory.DIAGNOSTIC,
    requires_proxy_online=False,
    is_on_fn=lambda data: bool(data.aiostreams and data.aiostreams.online),
    attrs_fn=lambda data: _health_attrs(data.aiostreams),
)

MOVY_ONLINE_DESCRIPTION = StremioStackBinarySensorEntityDescription(
    key="movy_online",
    translation_key="movy_online",
    device_class=BinarySensorDeviceClass.CONNECTIVITY,
    entity_category=EntityCategory.DIAGNOSTIC,
    requires_proxy_online=False,
    is_on_fn=lambda data: bool(data.movy and data.movy.online),
    attrs_fn=lambda data: _health_attrs(data.movy),
)

UPSTREAM_RATE_LIMITED_DESCRIPTION = StremioStackBinarySensorEntityDescription(
    key="upstream_rate_limited",
    translation_key="upstream_rate_limited",
    device_class=BinarySensorDeviceClass.PROBLEM,
    entity_category=EntityCategory.DIAGNOSTIC,
    requires_proxy_online=True,
    is_on_fn=lambda data: data.total_host_backoffs > 0,
    attrs_fn=lambda data: {
        "total_backoffs": data.total_host_backoffs,
        "affected_hosts": data.affected_backoff_hosts,
    },
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Set up Stremio Stack binary sensors from a config entry."""
    coordinator: StremioStackCoordinator = hass.data[DOMAIN][entry.entry_id]
    cfg = coordinator.runtime_config

    descriptions: list[StremioStackBinarySensorEntityDescription] = [
        STREAMING_DESCRIPTION,
        PROXY_ONLINE_DESCRIPTION,
        UPSTREAM_RATE_LIMITED_DESCRIPTION,
    ]
    if cfg.aiostreams_url:
        descriptions.append(AIOSTREAMS_ONLINE_DESCRIPTION)
    if cfg.movy_url:
        descriptions.append(MOVY_ONLINE_DESCRIPTION)

    async_add_entities(
        StremioStackBinarySensor(coordinator, description)
        for description in descriptions
    )


class StremioStackBinarySensor(
    CoordinatorEntity[StremioStackCoordinator], BinarySensorEntity
):
    """Representation of a Stremio Stack binary sensor."""

    entity_description: StremioStackBinarySensorEntityDescription
    _attr_has_entity_name = True

    def __init__(
        self,
        coordinator: StremioStackCoordinator,
        description: StremioStackBinarySensorEntityDescription,
    ) -> None:
        """Initialize the binary sensor."""
        super().__init__(coordinator)
        self.entity_description = description
        self._attr_unique_id = f"{coordinator.entry.entry_id}_{description.key}"
        self._attr_device_info = coordinator.device_info

    @property
    def available(self) -> bool:
        """Keep connectivity sensors always available so offline automations trigger."""
        if self.coordinator.data is None:
            return False
        if self.entity_description.requires_proxy_online:
            return super().available and self.coordinator.data.proxy_online
        return True

    @property
    def is_on(self) -> bool | None:
        """Return True if the binary sensor is active."""
        if self.coordinator.data is None:
            return None
        if (
            self.entity_description.requires_proxy_online
            and not self.coordinator.data.proxy_online
        ):
            return None
        return self.entity_description.is_on_fn(self.coordinator.data)

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        """Return JSON-serializable state attributes."""
        if self.coordinator.data is None or self.entity_description.attrs_fn is None:
            return None
        if (
            self.entity_description.requires_proxy_online
            and not self.coordinator.data.proxy_online
        ):
            return None
        return self.entity_description.attrs_fn(self.coordinator.data)
