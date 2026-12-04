"""Async API client and defensive data model for Stremio Stack."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import math
import time
from typing import Any

import aiohttp

from .const import DEFAULT_TIMEOUT, MAX_STATE_LENGTH, normalize_url


class StremioStackError(Exception):
    """Base error for Stremio Stack API failures."""


class StremioStackConnectionError(StremioStackError):
    """Raised when the proxy cannot be reached."""


class StremioStackTimeoutError(StremioStackError):
    """Raised when a proxy request times out."""


class StremioStackInvalidResponseError(StremioStackError):
    """Raised when the proxy returns unexpected/corrupt data."""


@dataclass(frozen=True, slots=True)
class ServiceHealth:
    """Health check snapshot for an individual container endpoint."""

    online: bool
    latency_ms: float | None = None
    version: str | None = None
    error: str | None = None


@dataclass(frozen=True, slots=True)
class ActiveStreamInfo:
    """Normalized active stream record across progressive, HLS, and DASH."""

    id: str
    mode: str
    filename: str
    host: str
    bytes_sent: int
    total_size: int | None
    speed_bytes_per_sec: float
    concurrency: int
    segments_served: int
    cache_hits: int
    chunks_fetched: int


@dataclass(frozen=True, slots=True)
class HostConcurrencyInfo:
    """Per-host adaptive concurrency metrics."""

    host: str
    target: int
    in_flight: int
    backoffs: int


@dataclass(frozen=True, slots=True)
class StremioStackSnapshot:
    """Complete point-in-time snapshot polled from the Stremio stack."""

    proxy: ServiceHealth
    aiostreams: ServiceHealth | None = None
    movy: ServiceHealth | None = None

    uptime_sec: int = 0

    progressive_streams: tuple[ActiveStreamInfo, ...] = ()
    hls_streams: tuple[ActiveStreamInfo, ...] = ()
    dash_streams: tuple[ActiveStreamInfo, ...] = ()

    progressive_total_streams: int = 0
    hls_total_streams: int = 0
    dash_total_streams: int = 0

    progressive_bytes_served: int = 0
    hls_bytes_served: int = 0
    dash_bytes_served: int = 0

    byte_range_cache_bytes: int = 0
    byte_range_max_bytes: int = 0
    byte_range_cache_entries: int = 0
    byte_range_hits: int = 0
    byte_range_misses: int = 0
    byte_range_evictions: int = 0

    hls_cached_segments: int = 0
    hls_cached_bytes: int = 0
    hls_tracked_playlists: int = 0
    hls_hits: int = 0
    hls_misses: int = 0

    dash_manifests_served: int = 0
    dash_segments_served: int = 0

    hosts: tuple[HostConcurrencyInfo, ...] = ()
    config_summary: dict[str, int] = field(default_factory=dict)

    @property
    def proxy_online(self) -> bool:
        """Return whether multibyte-proxy responded with valid metrics."""
        return self.proxy.online

    @property
    def all_active_streams(self) -> tuple[ActiveStreamInfo, ...]:
        """Return all active streams across progressive, HLS, and DASH."""
        return self.progressive_streams + self.hls_streams + self.dash_streams

    @property
    def active_stream_count(self) -> int:
        """Return total active streams across all accelerators."""
        return len(self.all_active_streams)

    @property
    def is_streaming(self) -> bool:
        """Return True if at least one stream is currently active."""
        return self.active_stream_count > 0

    @property
    def total_streams_served(self) -> int:
        """Return cumulative streams served since proxy start."""
        return (
            self.progressive_total_streams
            + self.hls_total_streams
            + self.dash_total_streams
        )

    @property
    def total_bytes_served(self) -> int:
        """Return total bytes served across progressive, HLS, and DASH."""
        return (
            self.progressive_bytes_served
            + self.hls_bytes_served
            + self.dash_bytes_served
        )

    @property
    def total_data_gb(self) -> float:
        """Return total data accelerated in gigabytes (GiB -> decimal 2dp)."""
        return round(self.total_bytes_served / (1024**3), 3)

    @property
    def total_ram_bytes(self) -> int:
        """Return combined RAM used by byte-range and HLS caches."""
        return self.byte_range_cache_bytes + self.hls_cached_bytes

    @property
    def total_ram_mb(self) -> float:
        """Return combined RAM cache usage in MB."""
        return round(self.total_ram_bytes / (1024**2), 2)

    @property
    def max_ram_mb(self) -> float:
        """Return configured byte-range RAM cap in MB."""
        return round(self.byte_range_max_bytes / (1024**2), 2)

    @property
    def ram_pct(self) -> float:
        """Return RAM utilization percentage clamped to [0, 100]."""
        if self.byte_range_max_bytes <= 0:
            return 0.0
        pct = (self.total_ram_bytes / self.byte_range_max_bytes) * 100.0
        return round(min(100.0, max(0.0, pct)), 1)

    @property
    def live_throughput_mbps(self) -> float:
        """Return aggregate live throughput across active streams in Mbit/s."""
        total_bps = sum(s.speed_bytes_per_sec for s in self.all_active_streams)
        return round((total_bps * 8.0) / 1_000_000.0, 2)

    @property
    def byte_range_hit_pct(self) -> float:
        """Return byte-range cache hit percentage."""
        total = self.byte_range_hits + self.byte_range_misses
        if total <= 0:
            return 0.0
        return round((self.byte_range_hits / total) * 100.0, 1)

    @property
    def hls_hit_pct(self) -> float:
        """Return HLS segment cache hit percentage."""
        total = self.hls_hits + self.hls_misses
        if total <= 0:
            return 0.0
        return round((self.hls_hits / total) * 100.0, 1)

    @property
    def cache_hit_ratio_pct(self) -> float:
        """Return combined byte-range + HLS cache hit percentage."""
        hits = self.byte_range_hits + self.hls_hits
        total = hits + self.byte_range_misses + self.hls_misses
        if total <= 0:
            return 0.0
        return round((hits / total) * 100.0, 1)

    @property
    def total_host_backoffs(self) -> int:
        """Return total adaptive backoff events across all upstream hosts."""
        return sum(h.backoffs for h in self.hosts)

    @property
    def affected_backoff_hosts(self) -> list[str]:
        """Return upstream hosts that have experienced adaptive rate-limit backoffs."""
        return [h.host for h in self.hosts if h.backoffs > 0]

    @property
    def now_playing_filenames(self) -> list[str]:
        """Return deduplicated list of active stream filenames in display order."""
        seen: dict[str, None] = {}
        for stream in self.all_active_streams:
            label = stream.filename or stream.host or "Unknown"
            seen.setdefault(label, None)
        return list(seen.keys())

    @property
    def now_playing_state(self) -> str:
        """Return HA-safe (<= 255 chars) Now Playing state string."""
        names = self.now_playing_filenames
        if not names:
            return "Idle"
        joined = ", ".join(names)
        if len(joined) <= MAX_STATE_LENGTH:
            return joined
        return f"{joined[: MAX_STATE_LENGTH - 1].rstrip()}…"


def _safe_dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _safe_list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _safe_str(value: Any, default: str = "") -> str:
    if value is None or isinstance(value, (dict, list, bool)):
        return default
    text = str(value).strip()
    return text if text else default


def _safe_non_neg_float(value: Any, default: float = 0.0) -> float:
    if value is None or isinstance(value, (bool, dict, list)):
        return default
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(num) or num < 0.0:
        return default
    return num


def _safe_non_neg_int(value: Any, default: int = 0) -> int:
    num = _safe_non_neg_float(value, default=-1.0)
    if num < 0.0:
        return default
    return int(num)


def _safe_optional_size(value: Any) -> int | None:
    if value is None or isinstance(value, (bool, dict, list)):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num) or num < 0.0:
        return None
    return int(num)


def _parse_active_streams(
    raw_items: Any, default_mode: str
) -> tuple[ActiveStreamInfo, ...]:
    result: list[ActiveStreamInfo] = []
    for idx, item in enumerate(_safe_list(raw_items)):
        if not isinstance(item, dict):
            continue
        host = _safe_str(item.get("host"), "unknown")
        filename = _safe_str(item.get("filename"), host)
        mode = _safe_str(item.get("mode"), default_mode)
        stream_id = _safe_str(item.get("id"), f"{default_mode}-{idx + 1}")

        concurrency = _safe_non_neg_int(
            item.get("concurrency", item.get("prefetchAhead", 1)),
            default=1,
        )
        result.append(
            ActiveStreamInfo(
                id=stream_id,
                mode=mode,
                filename=filename,
                host=host,
                bytes_sent=_safe_non_neg_int(item.get("bytesSent"), 0),
                total_size=_safe_optional_size(item.get("totalSize")),
                speed_bytes_per_sec=_safe_non_neg_float(
                    item.get("speedBytesPerSec"), 0.0
                ),
                concurrency=max(1, concurrency),
                segments_served=_safe_non_neg_int(item.get("segmentsServed"), 0),
                cache_hits=_safe_non_neg_int(item.get("cacheHits"), 0),
                chunks_fetched=_safe_non_neg_int(item.get("chunksFetched"), 0),
            )
        )
    return tuple(result)


def _parse_hosts(raw_hosts: Any) -> tuple[HostConcurrencyInfo, ...]:
    hosts_dict = _safe_dict(raw_hosts)
    parsed: list[HostConcurrencyInfo] = []
    for host, stats in sorted(hosts_dict.items()):
        if not isinstance(host, str) or not host.strip():
            continue
        st = _safe_dict(stats)
        parsed.append(
            HostConcurrencyInfo(
                host=host.strip(),
                target=_safe_non_neg_int(st.get("target"), 0),
                in_flight=_safe_non_neg_int(st.get("inFlight"), 0),
                backoffs=_safe_non_neg_int(st.get("backoffs"), 0),
            )
        )
    return tuple(parsed)


def is_valid_proxy_metrics_payload(payload: Any) -> bool:
    """Return True if payload looks like a multibyte-proxy /metrics response."""
    if not isinstance(payload, dict):
        return False
    br = payload.get("byteRange")
    hls = payload.get("hls")
    return isinstance(br, dict) and isinstance(hls, dict)


def parse_proxy_metrics(
    payload: dict[str, Any],
    proxy_health: ServiceHealth,
    aiostreams_health: ServiceHealth | None = None,
    movy_health: ServiceHealth | None = None,
) -> StremioStackSnapshot:
    """Convert raw /metrics JSON into a defensive StremioStackSnapshot."""
    br = _safe_dict(payload.get("byteRange"))
    hls = _safe_dict(payload.get("hls"))
    dash = _safe_dict(payload.get("dash"))
    cfg = _safe_dict(payload.get("config"))

    max_ram_bytes = _safe_non_neg_int(
        br.get("cacheMaxBytes", cfg.get("maxRamBytes", 0)),
        default=0,
    )

    config_summary: dict[str, int] = {}
    for key in (
        "concurrency",
        "maxHostConcurrency",
        "chunkSizeBytes",
        "prefetchAheadChunks",
        "maxRamBytes",
    ):
        if key in cfg:
            config_summary[key] = _safe_non_neg_int(cfg.get(key), 0)

    return StremioStackSnapshot(
        proxy=proxy_health,
        aiostreams=aiostreams_health,
        movy=movy_health,
        uptime_sec=_safe_non_neg_int(payload.get("uptimeSec"), 0),
        progressive_streams=_parse_active_streams(
            br.get("activeStreams"), "multi-range"
        ),
        hls_streams=_parse_active_streams(hls.get("activeStreams"), "hls"),
        dash_streams=_parse_active_streams(dash.get("activeStreams"), "dash"),
        progressive_total_streams=_safe_non_neg_int(br.get("totalStreamsServed"), 0),
        hls_total_streams=_safe_non_neg_int(hls.get("totalStreamsServed"), 0),
        dash_total_streams=_safe_non_neg_int(dash.get("totalStreamsServed"), 0),
        progressive_bytes_served=_safe_non_neg_int(br.get("totalBytesServed"), 0),
        hls_bytes_served=_safe_non_neg_int(hls.get("totalBytesServed"), 0),
        dash_bytes_served=_safe_non_neg_int(dash.get("totalBytesServed"), 0),
        byte_range_cache_bytes=_safe_non_neg_int(br.get("cacheUsedBytes"), 0),
        byte_range_max_bytes=max_ram_bytes,
        byte_range_cache_entries=_safe_non_neg_int(br.get("cacheEntries"), 0),
        byte_range_hits=_safe_non_neg_int(br.get("cacheHits"), 0),
        byte_range_misses=_safe_non_neg_int(br.get("cacheMisses"), 0),
        byte_range_evictions=_safe_non_neg_int(br.get("cacheEvictions"), 0),
        hls_cached_segments=_safe_non_neg_int(hls.get("cachedSegments"), 0),
        hls_cached_bytes=_safe_non_neg_int(hls.get("cachedBytes"), 0),
        hls_tracked_playlists=_safe_non_neg_int(hls.get("trackedPlaylists"), 0),
        hls_hits=_safe_non_neg_int(hls.get("hits"), 0),
        hls_misses=_safe_non_neg_int(hls.get("misses"), 0),
        dash_manifests_served=_safe_non_neg_int(dash.get("manifestsServed"), 0),
        dash_segments_served=_safe_non_neg_int(dash.get("segmentsServed"), 0),
        hosts=_parse_hosts(br.get("hostConcurrency")),
        config_summary=config_summary,
    )


class StremioStackApiClient:
    """Async HTTP client polling Multibyte Proxy, AIOStreams, and Movy."""

    def __init__(
        self,
        session: aiohttp.ClientSession,
        proxy_url: str,
        aiostreams_url: str | None = None,
        movy_url: str | None = None,
        *,
        verify_ssl: bool = True,
        timeout_seconds: float = DEFAULT_TIMEOUT,
    ) -> None:
        """Initialize the API client with normalized URLs."""
        self._session = session
        self.proxy_url = normalize_url(proxy_url)
        self.aiostreams_url = (
            normalize_url(aiostreams_url)
            if aiostreams_url and aiostreams_url.strip()
            else None
        )
        self.movy_url = (
            normalize_url(movy_url) if movy_url and movy_url.strip() else None
        )
        self._ssl: bool | None = None if verify_ssl else False
        self._timeout = aiohttp.ClientTimeout(total=timeout_seconds)

    async def _fetch_json(self, url: str) -> tuple[Any, float]:
        """Fetch JSON from url and return (parsed_json, latency_ms)."""
        start = time.monotonic()
        try:
            async with self._session.get(
                url,
                timeout=self._timeout,
                ssl=self._ssl,
                headers={"Accept": "application/json"},
            ) as resp:
                elapsed_ms = round((time.monotonic() - start) * 1000.0, 1)
                if resp.status != 200:
                    raise StremioStackInvalidResponseError(
                        f"HTTP {resp.status} from {url}"
                    )
                try:
                    data = await resp.json(content_type=None)
                except (ValueError, aiohttp.ContentTypeError) as err:
                    raise StremioStackInvalidResponseError(
                        f"Invalid JSON from {url}"
                    ) from err
                return data, elapsed_ms
        except asyncio.TimeoutError as err:
            raise StremioStackTimeoutError(f"Timed out requesting {url}") from err
        except aiohttp.ClientError as err:
            raise StremioStackConnectionError(
                f"Connection failed for {url}: {err}"
            ) from err

    async def async_validate_proxy(self) -> StremioStackSnapshot:
        """Validate proxy URL connectivity and schema during ConfigFlow."""
        metrics_url = f"{self.proxy_url}/metrics"
        payload, latency_ms = await self._fetch_json(metrics_url)
        if not is_valid_proxy_metrics_payload(payload):
            raise StremioStackInvalidResponseError(
                "Endpoint did not return valid multibyte-proxy /metrics JSON"
            )
        return parse_proxy_metrics(
            payload,
            proxy_health=ServiceHealth(online=True, latency_ms=latency_ms),
        )

    async def _poll_proxy(self) -> tuple[ServiceHealth, dict[str, Any] | None]:
        metrics_url = f"{self.proxy_url}/metrics"
        try:
            payload, latency_ms = await self._fetch_json(metrics_url)
            if not is_valid_proxy_metrics_payload(payload):
                return (
                    ServiceHealth(
                        online=False,
                        latency_ms=latency_ms,
                        error="Invalid /metrics payload",
                    ),
                    None,
                )
            return ServiceHealth(online=True, latency_ms=latency_ms), payload
        except StremioStackError as err:
            return ServiceHealth(online=False, error=str(err)), None

    async def _poll_aiostreams(self) -> ServiceHealth | None:
        if not self.aiostreams_url:
            return None
        status_url = f"{self.aiostreams_url}/api/v1/status"
        try:
            payload, latency_ms = await self._fetch_json(status_url)
            if not isinstance(payload, dict) or payload.get("success") is False:
                return ServiceHealth(
                    online=False,
                    latency_ms=latency_ms,
                    error="AIOStreams reported unhealthy status",
                )
            data = _safe_dict(payload.get("data"))
            version = _safe_str(data.get("version") or payload.get("version")) or None
            return ServiceHealth(
                online=True, latency_ms=latency_ms, version=version
            )
        except StremioStackError as err:
            return ServiceHealth(online=False, error=str(err))

    async def _poll_movy(self) -> ServiceHealth | None:
        if not self.movy_url:
            return None
        health_url = f"{self.movy_url}/health"
        try:
            payload, latency_ms = await self._fetch_json(health_url)
            if not isinstance(payload, dict) or payload.get("status") != "ok":
                return ServiceHealth(
                    online=False,
                    latency_ms=latency_ms,
                    error="Movy /health did not return status=ok",
                )
            version = _safe_str(payload.get("version")) or None
            return ServiceHealth(
                online=True, latency_ms=latency_ms, version=version
            )
        except StremioStackError as err:
            return ServiceHealth(online=False, error=str(err))

    async def async_get_snapshot(self) -> StremioStackSnapshot:
        """Poll all configured endpoints concurrently and return a safe snapshot."""
        (proxy_health, proxy_payload), aiostreams_health, movy_health = (
            await asyncio.gather(
                self._poll_proxy(),
                self._poll_aiostreams(),
                self._poll_movy(),
            )
        )

        if proxy_health.online and proxy_payload is not None:
            return parse_proxy_metrics(
                proxy_payload,
                proxy_health=proxy_health,
                aiostreams_health=aiostreams_health,
                movy_health=movy_health,
            )

        return StremioStackSnapshot(
            proxy=proxy_health,
            aiostreams=aiostreams_health,
            movy=movy_health,
        )
