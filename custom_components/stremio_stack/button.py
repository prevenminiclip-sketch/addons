"""Button platform for the Stremio Stack integration."""

from __future__ import annotations

from homeassistant.components.button import ButtonEntity, ButtonEntityDescription
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import DOMAIN
from .coordinator import StremioStackCoordinator

REFRESH_BUTTON_DESCRIPTION = ButtonEntityDescription(
    key="refresh_metrics",
    translation_key="refresh_metrics",
    icon="mdi:refresh",
    entity_category=EntityCategory.DIAGNOSTIC,
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Set up Stremio Stack button entities from a config entry."""
    coordinator: StremioStackCoordinator = hass.data[DOMAIN][entry.entry_id]
    async_add_entities([StremioStackRefreshButton(coordinator)])


class StremioStackRefreshButton(
    CoordinatorEntity[StremioStackCoordinator], ButtonEntity
):
    """Diagnostic button to trigger an immediate stack metrics refresh."""

    entity_description = REFRESH_BUTTON_DESCRIPTION
    _attr_has_entity_name = True

    def __init__(self, coordinator: StremioStackCoordinator) -> None:
        """Initialize the refresh button."""
        super().__init__(coordinator)
        self._attr_unique_id = (
            f"{coordinator.entry.entry_id}_{REFRESH_BUTTON_DESCRIPTION.key}"
        )
        self._attr_device_info = coordinator.device_info

    @property
    def available(self) -> bool:
        """Keep refresh button always available so users can probe recovery."""
        return True

    async def async_press(self) -> None:
        """Request an immediate coordinator refresh."""
        await self.coordinator.async_request_refresh()
