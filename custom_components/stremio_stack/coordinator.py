"""DataUpdateCoordinator for the Stremio Stack integration."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
import logging
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator

from .api import StremioStackApiClient, StremioStackSnapshot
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

_LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class EntryRuntimeConfig:
    """Merged runtime settings derived from ConfigEntry.data + ConfigEntry.options."""

    name: str
    proxy_url: str
    aiostreams_url: str | None
    movy_url: str | None
    scan_interval: int
    verify_ssl: bool


def get_entry_config(entry: ConfigEntry) -> EntryRuntimeConfig:
    """Resolve merged entry configuration (options override initial data)."""
    merged: dict[str, Any] = {**entry.data, **entry.options}

    name = str(merged.get(CONF_NAME) or entry.title or DEFAULT_NAME).strip() or DEFAULT_NAME
    proxy_url = normalize_url(str(merged[CONF_PROXY_URL]))

    raw_aio = merged.get(CONF_AIOSTREAMS_URL)
    aiostreams_url = (
        normalize_url(str(raw_aio))
        if isinstance(raw_aio, str) and raw_aio.strip()
        else None
    )

    raw_movy = merged.get(CONF_MOVY_URL)
    movy_url = (
        normalize_url(str(raw_movy))
        if isinstance(raw_movy, str) and raw_movy.strip()
        else None
    )

    try:
        scan_interval = int(merged.get(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL))
    except (TypeError, ValueError):
        scan_interval = DEFAULT_SCAN_INTERVAL
    scan_interval = max(MIN_SCAN_INTERVAL, min(MAX_SCAN_INTERVAL, scan_interval))

    verify_ssl = bool(merged.get(CONF_VERIFY_SSL, DEFAULT_VERIFY_SSL))

    return EntryRuntimeConfig(
        name=name,
        proxy_url=proxy_url,
        aiostreams_url=aiostreams_url,
        movy_url=movy_url,
        scan_interval=scan_interval,
        verify_ssl=verify_ssl,
    )


def build_device_info(entry: ConfigEntry, cfg: EntryRuntimeConfig) -> DeviceInfo:
    """Build shared DeviceInfo grouping all entities under one Stremio Stack device."""
    return DeviceInfo(
        identifiers={(DOMAIN, entry.entry_id)},
        name=cfg.name,
        manufacturer="Stremio Stack",
        model="Multibyte Proxy + AIOStreams + Movy",
        configuration_url=f"{cfg.proxy_url}/status",
    )


class StremioStackCoordinator(DataUpdateCoordinator[StremioStackSnapshot]):
    """Coordinator polling Multibyte Proxy, AIOStreams, and Movy concurrently."""

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        client: StremioStackApiClient | None = None,
    ) -> None:
        """Initialize the Stremio Stack coordinator."""
        self.entry = entry
        self.runtime_config = get_entry_config(entry)
        self.device_info = build_device_info(entry, self.runtime_config)

        if client is None:
            session = async_get_clientsession(
                hass, verify_ssl=self.runtime_config.verify_ssl
            )
            client = StremioStackApiClient(
                session=session,
                proxy_url=self.runtime_config.proxy_url,
                aiostreams_url=self.runtime_config.aiostreams_url,
                movy_url=self.runtime_config.movy_url,
                verify_ssl=self.runtime_config.verify_ssl,
            )
        self.client = client

        super().__init__(
            hass,
            _LOGGER,
            name=f"{DOMAIN}_{entry.entry_id}",
            update_interval=timedelta(seconds=self.runtime_config.scan_interval),
        )

    async def _async_update_data(self) -> StremioStackSnapshot:
        """Fetch latest snapshot without marking connectivity sensors unavailable.

        Individual container failures are captured inside ServiceHealth objects so:
        - Connectivity binary sensors remain available and flip cleanly on -> off.
        - Proxy metric sensors check `coordinator.data.proxy_online` for availability
          so offline polls never inject fake 0s into total_increasing statistics.
        """
        snapshot = await self.client.async_get_snapshot()
        if not snapshot.proxy_online:
            _LOGGER.debug(
                "Multibyte Proxy offline at %s: %s",
                self.runtime_config.proxy_url,
                snapshot.proxy.error,
            )
        return snapshot
