"""Sensor platform for the Stremio Stack integration."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorEntityDescription,
    SensorStateClass,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import (
    PERCENTAGE,
    EntityCategory,
    UnitOfDataRate,
    UnitOfInformation,
    UnitOfTime,
)
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .api import ActiveStreamInfo, StremioStackSnapshot
from .const import DOMAIN
from .coordinator import StremioStackCoordinator


@dataclass(frozen=True, kw_only=True)
class StremioStackSensorEntityDescription(SensorEntityDescription):
    """Describe a Stremio Stack sensor entity."""

    value_fn: Callable[[StremioStackSnapshot], Any]
    attrs_fn: Callable[[StremioStackSnapshot], dict[str, Any]] | None = None


def _serialize_stream(stream: ActiveStreamInfo) -> dict[str, Any]:
    return {
        "id": stream.id,
        "mode": stream.mode,
        "filename": stream.filename,
        "host": stream.host,
        "bytes_sent": stream.bytes_sent,
        "total_size": stream.total_size,
        "speed_mbps": round((stream.speed_bytes_per_sec * 8.0) / 1_000_000.0, 2),
        "concurrency": stream.concurrency,
        "segments_served": stream.segments_served,
        "cache_hits": stream.cache_hits,
        "chunks_fetched": stream.chunks_fetched,
    }


def _throughput_mbps(streams: tuple[ActiveStreamInfo, ...]) -> float:
    return round(
        (sum(s.speed_bytes_per_sec for s in streams) * 8.0) / 1_000_000.0, 2
    )


SENSOR_DESCRIPTIONS: tuple[StremioStackSensorEntityDescription, ...] = (
    StremioStackSensorEntityDescription(
        key="active_streams",
        translation_key="active_streams",
        icon="mdi:play-network",
        native_unit_of_measurement="streams",
        state_class=SensorStateClass.MEASUREMENT,
        value_fn=lambda data: data.active_stream_count,
        attrs_fn=lambda data: {
            "progressive_count": len(data.progressive_streams),
            "hls_count": len(data.hls_streams),
            "dash_count": len(data.dash_streams),
            "streams": [_serialize_stream(s) for s in data.all_active_streams],
        },
    ),
    StremioStackSensorEntityDescription(
        key="now_playing",
        translation_key="now_playing",
        icon="mdi:movie-open-play",
        value_fn=lambda data: data.now_playing_state,
        attrs_fn=lambda data: {
            "filenames": data.now_playing_filenames,
            "modes": [s.mode for s in data.all_active_streams],
            "hosts": sorted({s.host for s in data.all_active_streams}),
            "stream_count": data.active_stream_count,
        },
    ),
    StremioStackSensorEntityDescription(
        key="live_throughput",
        translation_key="live_throughput",
        icon="mdi:speedometer",
        device_class=SensorDeviceClass.DATA_RATE,
        state_class=SensorStateClass.MEASUREMENT,
        native_unit_of_measurement=UnitOfDataRate.MEGABITS_PER_SECOND,
        suggested_display_precision=1,
        value_fn=lambda data: data.live_throughput_mbps,
        attrs_fn=lambda data: {
            "progressive_mbps": _throughput_mbps(data.progressive_streams),
            "hls_mbps": _throughput_mbps(data.hls_streams),
            "dash_mbps": _throughput_mbps(data.dash_streams),
            "active_streams": data.active_stream_count,
        },
    ),
    StremioStackSensorEntityDescription(
        key="total_data_accelerated",
        translation_key="total_data_accelerated",
        icon="mdi:database-arrow-down",
        device_class=SensorDeviceClass.DATA_SIZE,
        state_class=SensorStateClass.TOTAL_INCREASING,
        native_unit_of_measurement=UnitOfInformation.GIGABYTES,
        suggested_display_precision=2,
        value_fn=lambda data: data.total_data_gb,
        attrs_fn=lambda data: {
            "progressive_gb": round(data.progressive_bytes_served / (1024**3), 3),
            "hls_gb": round(data.hls_bytes_served / (1024**3), 3),
            "dash_gb": round(data.dash_bytes_served / (1024**3), 3),
            "total_bytes": data.total_bytes_served,
        },
    ),
    StremioStackSensorEntityDescription(
        key="ram_buffer_used",
        translation_key="ram_buffer_used",
        icon="mdi:memory",
        device_class=SensorDeviceClass.DATA_SIZE,
        state_class=SensorStateClass.MEASUREMENT,
        native_unit_of_measurement=UnitOfInformation.MEGABYTES,
        suggested_display_precision=1,
        value_fn=lambda data: data.total_ram_mb,
        attrs_fn=lambda data: {
            "ram_pct": data.ram_pct,
            "max_ram_mb": data.max_ram_mb,
            "byte_range_mb": round(data.byte_range_cache_bytes / (1024**2), 2),
            "hls_mb": round(data.hls_cached_bytes / (1024**2), 2),
            "cached_chunks": data.byte_range_cache_entries,
            "cached_hls_segments": data.hls_cached_segments,
            "cache_evictions": data.byte_range_evictions,
        },
    ),
    StremioStackSensorEntityDescription(
        key="cache_hit_ratio",
        translation_key="cache_hit_ratio",
        icon="mdi:cached",
        state_class=SensorStateClass.MEASUREMENT,
        native_unit_of_measurement=PERCENTAGE,
        suggested_display_precision=1,
        value_fn=lambda data: data.cache_hit_ratio_pct,
        attrs_fn=lambda data: {
            "byte_range_hit_pct": data.byte_range_hit_pct,
            "hls_hit_pct": data.hls_hit_pct,
            "byte_range_hits": data.byte_range_hits,
            "byte_range_misses": data.byte_range_misses,
            "hls_hits": data.hls_hits,
            "hls_misses": data.hls_misses,
        },
    ),
    StremioStackSensorEntityDescription(
        key="total_streams_served",
        translation_key="total_streams_served",
        icon="mdi:counter",
        state_class=SensorStateClass.TOTAL_INCREASING,
        value_fn=lambda data: data.total_streams_served,
        attrs_fn=lambda data: {
            "progressive_total": data.progressive_total_streams,
            "hls_total": data.hls_total_streams,
            "dash_total": data.dash_total_streams,
            "dash_manifests_served": data.dash_manifests_served,
            "dash_segments_served": data.dash_segments_served,
        },
    ),
    StremioStackSensorEntityDescription(
        key="proxy_uptime",
        translation_key="proxy_uptime",
        icon="mdi:timer-outline",
        device_class=SensorDeviceClass.DURATION,
        state_class=SensorStateClass.MEASUREMENT,
        native_unit_of_measurement=UnitOfTime.SECONDS,
        entity_category=EntityCategory.DIAGNOSTIC,
        value_fn=lambda data: data.uptime_sec,
        attrs_fn=lambda data: {
            "tracked_playlists": data.hls_tracked_playlists,
            "config": dict(data.config_summary),
        },
    ),
    StremioStackSensorEntityDescription(
        key="host_backoffs",
        translation_key="host_backoffs",
        icon="mdi:shield-alert-outline",
        state_class=SensorStateClass.MEASUREMENT,
        entity_category=EntityCategory.DIAGNOSTIC,
        value_fn=lambda data: data.total_host_backoffs,
        attrs_fn=lambda data: {
            "affected_hosts": data.affected_backoff_hosts,
            "hosts": {
                h.host: {
                    "target": h.target,
                    "in_flight": h.in_flight,
                    "backoffs": h.backoffs,
                }
                for h in data.hosts
            },
        },
    ),
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Set up Stremio Stack sensors from a config entry."""
    coordinator: StremioStackCoordinator = hass.data[DOMAIN][entry.entry_id]
    async_add_entities(
        StremioStackSensor(coordinator, description)
        for description in SENSOR_DESCRIPTIONS
    )


class StremioStackSensor(CoordinatorEntity[StremioStackCoordinator], SensorEntity):
    """Representation of a Stremio Stack metric sensor."""

    entity_description: StremioStackSensorEntityDescription
    _attr_has_entity_name = True

    def __init__(
        self,
        coordinator: StremioStackCoordinator,
        description: StremioStackSensorEntityDescription,
    ) -> None:
        """Initialize the sensor."""
        super().__init__(coordinator)
        self.entity_description = description
        self._attr_unique_id = f"{coordinator.entry.entry_id}_{description.key}"
        self._attr_device_info = coordinator.device_info

    @property
    def available(self) -> bool:
        """Mark metric sensors unavailable when proxy is offline.

        Prevents emitting fake 0 values into total_increasing long-term statistics.
        """
        return (
            super().available
            and self.coordinator.data is not None
            and self.coordinator.data.proxy_online
        )

    @property
    def native_value(self) -> Any:
        """Return the sensor value."""
        if self.coordinator.data is None or not self.coordinator.data.proxy_online:
            return None
        return self.entity_description.value_fn(self.coordinator.data)

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        """Return rich JSON-serializable metadata attributes."""
        if (
            self.coordinator.data is None
            or not self.coordinator.data.proxy_online
            or self.entity_description.attrs_fn is None
        ):
            return None
        return self.entity_description.attrs_fn(self.coordinator.data)
