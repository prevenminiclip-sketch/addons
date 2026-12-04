"""Exhaustive test suite for the Stremio Stack Home Assistant HACS integration.

Covers:
- URL normalization, strict validation, and credential redaction
- Defensive parsing of idle, progressive, HLS, DASH, combined, legacy, and adversarial payloads
- 255-character HA state truncation & deduplication
- Real async HTTP polling against live aiohttp.web servers (healthy, partial outage,
  proxy outage, total outage, timeout, corrupt HTML/JSON, rate-limit backoff, container restart)
- Full ConfigFlow, OptionsFlow (with HA 2025.12+ read-only config_entry check),
  Reconfigure flow, setup, reload, and unload lifecycles
- Sensor, BinarySensor, and Button availability, values, attributes, JSON serializability,
  and total_increasing statistics protection during outages
- Diagnostics redaction (keys, embedded URL credentials, query-string tokens)
- HACS & Hassfest static compliance + zero-secret hygiene audit
- Live end-to-end integration test against the actual compiled Node multibyte-proxy server
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import math
import os
import pathlib
import re
import socket
import subprocess
import sys
import time
from typing import Any

import aiohttp
from aiohttp import web
import pytest

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import AbortFlow

from custom_components.stremio_stack import async_setup_entry, async_unload_entry
from custom_components.stremio_stack.api import (
    ServiceHealth,
    StremioStackApiClient,
    StremioStackConnectionError,
    StremioStackInvalidResponseError,
    StremioStackTimeoutError,
    is_valid_proxy_metrics_payload,
    parse_proxy_metrics,
)
from custom_components.stremio_stack.binary_sensor import (
    AIOSTREAMS_ONLINE_DESCRIPTION,
    MOVY_ONLINE_DESCRIPTION,
    PROXY_ONLINE_DESCRIPTION,
    STREAMING_DESCRIPTION,
    UPSTREAM_RATE_LIMITED_DESCRIPTION,
    async_setup_entry as async_setup_binary_sensors,
)
from custom_components.stremio_stack.button import (
    REFRESH_BUTTON_DESCRIPTION,
    async_setup_entry as async_setup_buttons,
)
from custom_components.stremio_stack.config_flow import (
    StremioStackConfigFlow,
    StremioStackOptionsFlowHandler,
)
from custom_components.stremio_stack.const import (
    CONF_AIOSTREAMS_URL,
    CONF_MOVY_URL,
    CONF_NAME,
    CONF_PROXY_URL,
    CONF_SCAN_INTERVAL,
    CONF_VERIFY_SSL,
    DOMAIN,
    MAX_STATE_LENGTH,
    normalize_url,
    redact_url_credentials,
)
from custom_components.stremio_stack.coordinator import (
    StremioStackCoordinator,
    get_entry_config,
)
from custom_components.stremio_stack.diagnostics import (
    async_get_config_entry_diagnostics,
)
from custom_components.stremio_stack.sensor import (
    SENSOR_DESCRIPTIONS,
    async_setup_entry as async_setup_sensors,
)

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
COMP_DIR = REPO_ROOT / "custom_components" / "stremio_stack"


# ---------------------------------------------------------------------------
# Helpers & Fixtures
# ---------------------------------------------------------------------------


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _make_metrics_payload(
    *,
    uptime_sec: int = 3600,
    br_streams: list[dict[str, Any]] | None = None,
    hls_streams: list[dict[str, Any]] | None = None,
    dash_streams: list[dict[str, Any]] | None = None,
    br_total_streams: int = 0,
    hls_total_streams: int = 0,
    dash_total_streams: int = 0,
    br_bytes: int = 0,
    hls_bytes: int = 0,
    dash_bytes: int = 0,
    br_cache_used: int = 0,
    br_cache_max: int = 128 * 1024 * 1024,
    br_cache_entries: int = 0,
    br_hits: int = 0,
    br_misses: int = 0,
    br_evictions: int = 0,
    hls_cached_segs: int = 0,
    hls_cached_bytes: int = 0,
    hls_playlists: int = 0,
    hls_hits: int = 0,
    hls_misses: int = 0,
    dash_manifests: int = 0,
    dash_segments: int = 0,
    hosts: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "uptimeSec": uptime_sec,
        "config": {
            "concurrency": 5,
            "maxHostConcurrency": 6,
            "chunkSizeBytes": 4 * 1024 * 1024,
            "prefetchAheadChunks": 5,
            "maxRamBytes": br_cache_max,
        },
        "byteRange": {
            "activeStreams": br_streams or [],
            "totalStreamsServed": br_total_streams,
            "totalBytesServed": br_bytes,
            "cacheUsedBytes": br_cache_used,
            "cacheMaxBytes": br_cache_max,
            "cacheEntries": br_cache_entries,
            "cacheHits": br_hits,
            "cacheMisses": br_misses,
            "cacheEvictions": br_evictions,
            "probeCacheEntries": 2,
            "hostConcurrency": hosts or {},
        },
        "hls": {
            "activeStreams": hls_streams or [],
            "totalStreamsServed": hls_total_streams,
            "cachedSegments": hls_cached_segs,
            "cachedBytes": hls_cached_bytes,
            "trackedPlaylists": hls_playlists,
            "hits": hls_hits,
            "misses": hls_misses,
            "totalBytesServed": hls_bytes,
        },
        "dash": {
            "activeStreams": dash_streams or [],
            "totalStreamsServed": dash_total_streams,
            "manifestsServed": dash_manifests,
            "segmentsServed": dash_segments,
            "totalBytesServed": dash_bytes,
        },
    }


@asynccontextmanager
async def _run_http_server(app: web.Application):
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    sockets = site._server.sockets  # type: ignore[union-attr]
    port = sockets[0].getsockname()[1]
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        await runner.cleanup()


async def _setup_all_entities(hass: HomeAssistant, entry: ConfigEntry):
    ok = await async_setup_entry(hass, entry)
    assert ok is True
    sensors: list[Any] = []
    binary_sensors: list[Any] = []
    buttons: list[Any] = []
    await async_setup_sensors(hass, entry, sensors.extend)
    await async_setup_binary_sensors(hass, entry, binary_sensors.extend)
    await async_setup_buttons(hass, entry, buttons.extend)
    return (
        {e.entity_description.key: e for e in sensors},
        {e.entity_description.key: e for e in binary_sensors},
        {e.entity_description.key: e for e in buttons},
    )


# ---------------------------------------------------------------------------
# Group A — URL Validation & Redaction
# ---------------------------------------------------------------------------


def test_normalize_url_valid_cases() -> None:
    assert normalize_url("http://192.168.1.50:8888/") == "http://192.168.1.50:8888"
    assert (
        normalize_url("  HTTPS://Proxy.Example.DuckDNS.Org///  ")
        == "https://proxy.example.duckdns.org"
    )
    assert normalize_url("http://[::1]:8888/") == "http://[::1]:8888"
    assert (
        normalize_url("https://example.com/sub/path/")
        == "https://example.com/sub/path"
    )


@pytest.mark.parametrize(
    "bad_url",
    [
        None,
        "",
        "   ",
        "192.168.1.50:8888",
        "ftp://192.168.1.50:8888",
        "ws://192.168.1.50:8888",
        "http://",
        "https:///path",
        "http://192.168.1.50:99999",
        "http://192.168.1.50:0",
        "http://192.168.1.50:abc",
        "http://192.168.1.50:8888/metrics?api_password=secret",
        "http://192.168.1.50:8888#section",
        "http://192.168.1.50 :8888",
    ],
)
def test_normalize_url_rejects_invalid_inputs(bad_url: Any) -> None:
    with pytest.raises(ValueError):
        normalize_url(bad_url)


def test_redact_url_credentials() -> None:
    assert (
        redact_url_credentials("https://admin:supersecret@proxy.example.org:8443/p?token=xyz")
        == "https://proxy.example.org:8443/p"
    )
    assert redact_url_credentials("http://192.168.1.50:8888") == "http://192.168.1.50:8888"
    assert redact_url_credentials(None) is None
    assert redact_url_credentials("") == ""


# ---------------------------------------------------------------------------
# Group B — Defensive Parsing, Math & Edge Cases
# ---------------------------------------------------------------------------


def test_parse_idle_snapshot_no_div_by_zero() -> None:
    payload = _make_metrics_payload(br_cache_max=0)
    snap = parse_proxy_metrics(payload, ServiceHealth(online=True, latency_ms=4.2))
    assert snap.proxy_online is True
    assert snap.active_stream_count == 0
    assert snap.is_streaming is False
    assert snap.now_playing_state == "Idle"
    assert snap.now_playing_filenames == []
    assert snap.live_throughput_mbps == 0.0
    assert snap.total_data_gb == 0.0
    assert snap.total_ram_mb == 0.0
    assert snap.ram_pct == 0.0
    assert snap.byte_range_hit_pct == 0.0
    assert snap.hls_hit_pct == 0.0
    assert snap.cache_hit_ratio_pct == 0.0
    assert snap.total_host_backoffs == 0
    assert snap.affected_backoff_hosts == []


def test_parse_simultaneous_progressive_hls_and_dash() -> None:
    payload = _make_metrics_payload(
        uptime_sec=7200,
        br_streams=[
            {
                "id": "s1",
                "mode": "multi-range",
                "filename": "Inception.2010.2160p.mkv",
                "host": "ams-dl-01.easynews.com",
                "bytesSent": 50 * 1024 * 1024,
                "totalSize": 10 * 1024**3,
                "speedBytesPerSec": 50_000_000,  # 400 Mbps
                "concurrency": 5,
                "cacheHits": 12,
                "chunksFetched": 14,
            }
        ],
        hls_streams=[
            {
                "id": "hls-1",
                "mode": "hls",
                "filename": "My.Little.Pony.S01E12.1080p-Movy-Phoenix.m3u8",
                "host": "r6.warmsquare.org",
                "bytesSent": 24 * 1024 * 1024,
                "segmentsServed": 10,
                "cacheHits": 8,
                "prefetchAhead": 4,
                "speedBytesPerSec": 2_500_000,  # 20 Mbps
            }
        ],
        dash_streams=[
            {
                "id": "dash-1",
                "mode": "dash",
                "filename": "Show.S02E05.1080p-Movy-Nashville.mpd",
                "host": "cdn.warmsquare.org",
                "bytesSent": 10 * 1024 * 1024,
                "segmentsServed": 6,
                "speedBytesPerSec": 1_250_000,  # 10 Mbps
            }
        ],
        br_total_streams=4,
        hls_total_streams=7,
        dash_total_streams=2,
        br_bytes=2 * 1024**3,
        hls_bytes=1 * 1024**3,
        dash_bytes=512 * 1024**2,
        br_cache_used=32 * 1024**2,
        br_cache_max=128 * 1024**2,
        br_cache_entries=8,
        br_hits=30,
        br_misses=10,
        hls_cached_segs=12,
        hls_cached_bytes=32 * 1024**2,
        hls_playlists=2,
        hls_hits=40,
        hls_misses=10,
        dash_manifests=2,
        dash_segments=18,
        hosts={
            "ams-dl-01.easynews.com": {"target": 3, "inFlight": 2, "backoffs": 2},
            "dl.premiumize.me": {"target": 5, "inFlight": 0, "backoffs": 0},
        },
    )

    snap = parse_proxy_metrics(
        payload,
        proxy_health=ServiceHealth(online=True, latency_ms=3.1),
        aiostreams_health=ServiceHealth(online=True, latency_ms=5.0, version="2.38.1"),
        movy_health=ServiceHealth(online=True, latency_ms=2.2, version="1.3.0"),
    )

    assert snap.active_stream_count == 3
    assert snap.is_streaming is True
    assert snap.total_streams_served == 13
    assert snap.live_throughput_mbps == 430.0
    assert snap.total_data_gb == 3.5
    assert snap.total_ram_mb == 64.0
    assert snap.ram_pct == 50.0
    assert snap.byte_range_hit_pct == 75.0
    assert snap.hls_hit_pct == 80.0
    assert snap.cache_hit_ratio_pct == 77.8
    assert snap.total_host_backoffs == 2
    assert snap.affected_backoff_hosts == ["ams-dl-01.easynews.com"]
    assert snap.now_playing_filenames == [
        "Inception.2010.2160p.mkv",
        "My.Little.Pony.S01E12.1080p-Movy-Phoenix.m3u8",
        "Show.S02E05.1080p-Movy-Nashville.mpd",
    ]


def test_now_playing_truncates_safely_at_255_chars_and_deduplicates() -> None:
    long_names = [f"Very.Long.Movie.Release.Title.Number.{i:02d}.2160p.REMUX.DV.Atmos.mkv" for i in range(10)]
    streams = [
        {"id": f"s-{i}", "filename": name, "host": "cdn.example.com", "speedBytesPerSec": 1000}
        for i, name in enumerate(long_names)
    ]
    # Add duplicate of first filename to verify deduplication
    streams.append({"id": "dup", "filename": long_names[0], "host": "cdn.example.com", "speedBytesPerSec": 500})

    snap = parse_proxy_metrics(
        _make_metrics_payload(hls_streams=streams),
        ServiceHealth(online=True),
    )

    assert len(snap.now_playing_filenames) == 10
    assert snap.now_playing_filenames == long_names
    assert len(snap.now_playing_state) <= MAX_STATE_LENGTH
    assert snap.now_playing_state.endswith("…")


def test_backward_compat_older_proxy_payload_without_dash_or_hls_sessions() -> None:
    legacy_payload = {
        "uptimeSec": 120,
        "byteRange": {
            "activeStreams": [],
            "totalStreamsServed": 2,
            "totalBytesServed": 1048576,
            "cacheUsedBytes": 524288,
            "cacheMaxBytes": 134217728,
            "cacheEntries": 1,
            "cacheHits": 5,
            "cacheMisses": 1,
        },
        "hls": {
            "cachedSegments": 4,
            "cachedBytes": 2097152,
            "trackedPlaylists": 1,
            "hits": 3,
            "misses": 1,
            "totalBytesServed": 4194304,
        },
    }
    assert is_valid_proxy_metrics_payload(legacy_payload) is True
    snap = parse_proxy_metrics(legacy_payload, ServiceHealth(online=True))
    assert snap.active_stream_count == 0
    assert snap.total_streams_served == 2
    assert snap.hls_cached_segments == 4
    assert snap.dash_streams == ()
    assert snap.dash_segments_served == 0
    assert snap.hosts == ()


def test_adversarial_corrupt_fields_never_crash() -> None:
    corrupt_payload: dict[str, Any] = {
        "uptimeSec": "not-a-number",
        "config": "bad-config",
        "byteRange": {
            "activeStreams": [
                "not-a-dict",
                None,
                {
                    "id": None,
                    "mode": 123,
                    "filename": "",
                    "host": "cdn.test",
                    "bytesSent": -500,
                    "totalSize": -1,
                    "speedBytesPerSec": float("nan"),
                    "concurrency": True,  # bool must not coerce to 1 via int(True)
                    "cacheHits": float("inf"),
                    "chunksFetched": "7",
                },
            ],
            "totalStreamsServed": True,
            "totalBytesServed": -999,
            "cacheUsedBytes": None,
            "cacheMaxBytes": 0,
            "cacheHits": "10",
            "cacheMisses": "bad",
            "hostConcurrency": {
                "": {"target": 5},
                "bad.host": "not-a-dict",
                "good.host": {"target": "5", "inFlight": -2, "backoffs": "3"},
            },
        },
        "hls": {
            "activeStreams": None,
            "cachedSegments": -10,
            "cachedBytes": float("inf"),
            "hits": False,
            "misses": None,
            "totalBytesServed": "1048576",
        },
        "dash": "corrupt-dash",
    }

    snap = parse_proxy_metrics(corrupt_payload, ServiceHealth(online=True))
    assert snap.uptime_sec == 0
    assert snap.active_stream_count == 1
    s = snap.progressive_streams[0]
    assert s.filename == "cdn.test"
    assert s.bytes_sent == 0
    assert s.total_size is None
    assert s.speed_bytes_per_sec == 0.0
    assert s.chunks_fetched == 7
    assert snap.progressive_total_streams == 0  # bool rejected
    assert snap.hls_bytes_served == 1048576
    assert snap.hls_cached_bytes == 0  # inf rejected
    assert snap.byte_range_hits == 10
    assert snap.ram_pct == 0.0
    assert math.isfinite(snap.live_throughput_mbps)
    assert snap.total_host_backoffs == 3
    assert snap.affected_backoff_hosts == ["good.host"]


# ---------------------------------------------------------------------------
# Group C — Real Async HTTP Client & Outage / Timeout Edge Cases
# ---------------------------------------------------------------------------


def test_api_client_healthy_partial_total_outage_and_timeout() -> None:
    async def _run() -> None:
        state: dict[str, Any] = {
            "proxy_mode": "ok",
            "aio_mode": "ok",
            "movy_mode": "ok",
            "metrics": _make_metrics_payload(
                uptime_sec=500,
                hls_streams=[
                    {
                        "id": "hls-1",
                        "mode": "hls",
                        "filename": "Episode.S01E01.m3u8",
                        "host": "edge.movy.test",
                        "bytesSent": 8 * 1024 * 1024,
                        "segmentsServed": 4,
                        "cacheHits": 3,
                        "prefetchAhead": 4,
                        "speedBytesPerSec": 1_500_000,
                    }
                ],
                hls_total_streams=1,
                hls_bytes=8 * 1024 * 1024,
                hls_cached_segs=4,
                hls_cached_bytes=8 * 1024 * 1024,
                hls_hits=3,
                hls_misses=1,
            ),
        }

        async def handle_metrics(_req: web.Request) -> web.StreamResponse:
            m = state["proxy_mode"]
            if m == "ok":
                return web.json_response(state["metrics"])
            if m == "html_502":
                return web.Response(status=502, text="<html>Bad Gateway</html>", content_type="text/html")
            if m == "bad_json":
                return web.Response(status=200, text="{truncated", content_type="application/json")
            if m == "wrong_schema":
                return web.json_response({"status": "ok"})
            if m == "timeout":
                await asyncio.sleep(1.0)
                return web.json_response(state["metrics"])
            return web.Response(status=500, text="err")

        async def handle_aio(_req: web.Request) -> web.StreamResponse:
            m = state["aio_mode"]
            if m == "ok":
                return web.json_response({"success": True, "data": {"version": "2.38.1"}})
            if m == "unhealthy":
                return web.json_response({"success": False, "error": "db locked"})
            if m == "html_502":
                return web.Response(status=502, text="<html>502</html>", content_type="text/html")
            return web.Response(status=500)

        async def handle_movy(_req: web.Request) -> web.StreamResponse:
            m = state["movy_mode"]
            if m == "ok":
                return web.json_response({"status": "ok", "version": "1.3.0"})
            if m == "degraded":
                return web.json_response({"status": "degraded"})
            if m == "bad_json":
                return web.Response(status=200, text="not json")
            return web.Response(status=503)

        app = web.Application()
        app.router.add_get("/metrics", handle_metrics)
        app.router.add_get("/api/v1/status", handle_aio)
        app.router.add_get("/health", handle_movy)

        async with _run_http_server(app) as base_url, aiohttp.ClientSession() as session:
            client = StremioStackApiClient(
                session,
                proxy_url=base_url,
                aiostreams_url=base_url,
                movy_url=base_url,
                timeout_seconds=0.3,
            )

            # 1. All 3 healthy
            snap = await client.async_get_snapshot()
            assert snap.proxy_online is True
            assert snap.aiostreams is not None and snap.aiostreams.online is True
            assert snap.aiostreams.version == "2.38.1"
            assert snap.movy is not None and snap.movy.online is True
            assert snap.movy.version == "1.3.0"
            assert snap.active_stream_count == 1
            assert snap.now_playing_state == "Episode.S01E01.m3u8"

            # 2. AIOStreams 502 HTML while Proxy + Movy online
            state["aio_mode"] = "html_502"
            snap = await client.async_get_snapshot()
            assert snap.proxy_online is True
            assert snap.aiostreams is not None and snap.aiostreams.online is False
            assert snap.movy is not None and snap.movy.online is True

            # 3. AIOStreams success=False & Movy degraded
            state["aio_mode"] = "unhealthy"
            state["movy_mode"] = "degraded"
            snap = await client.async_get_snapshot()
            assert snap.proxy_online is True
            assert snap.aiostreams is not None and snap.aiostreams.online is False
            assert snap.movy is not None and snap.movy.online is False

            # 4. Proxy returns 502 HTML / truncated JSON / wrong schema while AIOStreams + Movy online
            state["aio_mode"] = "ok"
            state["movy_mode"] = "ok"
            for bad_mode in ("html_502", "bad_json", "wrong_schema"):
                state["proxy_mode"] = bad_mode
                with pytest.raises(StremioStackInvalidResponseError):
                    await client.async_validate_proxy()
                snap = await client.async_get_snapshot()
                assert snap.proxy_online is False
                assert snap.aiostreams is not None and snap.aiostreams.online is True
                assert snap.movy is not None and snap.movy.online is True

            # 5. Proxy timeout
            state["proxy_mode"] = "timeout"
            with pytest.raises(StremioStackTimeoutError):
                await client.async_validate_proxy()
            snap = await client.async_get_snapshot()
            assert snap.proxy_online is False
            assert snap.proxy.error and "Timed out" in snap.proxy.error
            assert snap.aiostreams is not None and snap.aiostreams.online is True

            # 6. Container restart counter drop
            state["proxy_mode"] = "ok"
            state["metrics"] = _make_metrics_payload(uptime_sec=5, hls_bytes=1024, hls_total_streams=0)
            snap = await client.async_get_snapshot()
            assert snap.proxy_online is True
            assert snap.uptime_sec == 5
            assert snap.total_bytes_served == 1024

            # 7. Total outage (closed port — allow >2s for Windows loopback RST)
            dead_port = _find_free_port()
            dead_url = f"http://127.0.0.1:{dead_port}"
            dead_client = StremioStackApiClient(
                session,
                proxy_url=dead_url,
                aiostreams_url=dead_url,
                movy_url=dead_url,
                timeout_seconds=5.0,
            )
            with pytest.raises(StremioStackConnectionError):
                await dead_client.async_validate_proxy()
            dead_snap = await dead_client.async_get_snapshot()
            assert dead_snap.proxy_online is False
            assert dead_snap.aiostreams is not None and dead_snap.aiostreams.online is False
            assert dead_snap.movy is not None and dead_snap.movy.online is False

    asyncio.run(_run())


def test_verify_ssl_flag_passed_to_aiohttp() -> None:
    captured_ssl: list[Any] = []

    class _FakeResponse:
        status = 200

        async def __aenter__(self) -> _FakeResponse:
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        async def json(self, content_type: Any = None) -> dict[str, Any]:
            return _make_metrics_payload()

    class _FakeSession:
        def get(self, url: str, *, timeout: Any, ssl: Any, headers: Any) -> _FakeResponse:
            captured_ssl.append(ssl)
            return _FakeResponse()

    async def _run() -> None:
        c_strict = StremioStackApiClient(
            _FakeSession(), "https://proxy.example.org", verify_ssl=True  # type: ignore[arg-type]
        )
        c_relaxed = StremioStackApiClient(
            _FakeSession(), "https://proxy.example.org", verify_ssl=False  # type: ignore[arg-type]
        )
        await c_strict.async_validate_proxy()
        await c_relaxed.async_validate_proxy()

    asyncio.run(_run())
    assert captured_ssl == [None, False]


# ---------------------------------------------------------------------------
# Group D — ConfigFlow, OptionsFlow, Reconfigure, Setup & Unload
# ---------------------------------------------------------------------------


def test_config_flow_options_flow_and_reconfigure_full_lifecycle() -> None:
    async def _run() -> None:
        proxy_mode = {"mode": "ok"}

        async def handle_metrics(_req: web.Request) -> web.StreamResponse:
            if proxy_mode["mode"] == "ok":
                return web.json_response(_make_metrics_payload(uptime_sec=90))
            if proxy_mode["mode"] == "timeout":
                await asyncio.sleep(0.5)
                return web.json_response(_make_metrics_payload())
            return web.json_response({"wrong": True})

        async def handle_aio_ok(_r: web.Request) -> web.StreamResponse:
            return web.json_response({"success": True})

        async def handle_movy_ok(_r: web.Request) -> web.StreamResponse:
            return web.json_response({"status": "ok"})

        app = web.Application()
        app.router.add_get("/metrics", handle_metrics)
        app.router.add_get("/api/v1/status", handle_aio_ok)
        app.router.add_get("/health", handle_movy_ok)

        async with _run_http_server(app) as base_url, aiohttp.ClientSession() as session:
            hass = HomeAssistant(session=session)

            # 1. Initial form display
            flow = StremioStackConfigFlow()
            flow.hass = hass
            form = await flow.async_step_user(None)
            assert form["type"] == "form"
            assert form["step_id"] == "user"
            assert form["errors"] == {}

            # 2. Invalid URLs & scan_interval errors
            bad_res = await flow.async_step_user(
                {
                    CONF_NAME: "Home",
                    CONF_PROXY_URL: "ftp://bad",
                    CONF_AIOSTREAMS_URL: "not-a-url",
                    CONF_MOVY_URL: "http://bad host",
                    CONF_SCAN_INTERVAL: 2,
                    CONF_VERIFY_SSL: True,
                }
            )
            assert bad_res["type"] == "form"
            assert bad_res["errors"] == {
                CONF_PROXY_URL: "invalid_url",
                CONF_AIOSTREAMS_URL: "invalid_url",
                CONF_MOVY_URL: "invalid_url",
                CONF_SCAN_INTERVAL: "invalid_scan_interval",
            }

            # 3. Scan interval > 300 & bool rejected
            for bad_interval in (301, True, "abc"):
                res_int = await flow.async_step_user(
                    {
                        CONF_NAME: "Home",
                        CONF_PROXY_URL: base_url,
                        CONF_SCAN_INTERVAL: bad_interval,
                        CONF_VERIFY_SSL: True,
                    }
                )
                assert res_int["errors"][CONF_SCAN_INTERVAL] == "invalid_scan_interval"

            # 4. Unreachable proxy -> cannot_connect
            dead_url = f"http://127.0.0.1:{_find_free_port()}"
            res_conn = await flow.async_step_user(
                {
                    CONF_NAME: "Home",
                    CONF_PROXY_URL: dead_url,
                    CONF_SCAN_INTERVAL: 10,
                    CONF_VERIFY_SSL: True,
                }
            )
            assert res_conn["errors"] == {"base": "cannot_connect"}

            # 5. Wrong JSON schema -> invalid_response
            proxy_mode["mode"] = "wrong"
            res_invalid = await flow.async_step_user(
                {
                    CONF_NAME: "Home",
                    CONF_PROXY_URL: base_url,
                    CONF_SCAN_INTERVAL: 10,
                    CONF_VERIFY_SSL: True,
                }
            )
            assert res_invalid["errors"] == {"base": "invalid_response"}

            # 5b. Scan interval exact boundary values (5 and 300) accepted
            proxy_mode["mode"] = "ok"
            for boundary_interval in (5, 300):
                b_flow = StremioStackConfigFlow()
                b_flow.hass = hass
                b_res = await b_flow.async_step_user(
                    {
                        CONF_NAME: "Boundary",
                        CONF_PROXY_URL: base_url,
                        CONF_SCAN_INTERVAL: boundary_interval,
                        CONF_VERIFY_SSL: True,
                    }
                )
                assert b_res["type"] == "create_entry"
                assert b_res["data"][CONF_SCAN_INTERVAL] == boundary_interval

            # 6. Happy path with trailing slashes & uppercase host -> normalized
            proxy_mode["mode"] = "ok"
            upper_url = base_url.replace("http://", "HTTP://") + "///"
            created = await flow.async_step_user(
                {
                    CONF_NAME: "  Living Room Stremio  ",
                    CONF_PROXY_URL: upper_url,
                    CONF_AIOSTREAMS_URL: f"{base_url}/",
                    CONF_MOVY_URL: "",
                    CONF_SCAN_INTERVAL: 15,
                    CONF_VERIFY_SSL: False,
                }
            )
            assert created["type"] == "create_entry"
            assert created["title"] == "Living Room Stremio"
            assert created["data"][CONF_PROXY_URL] == base_url
            assert created["data"][CONF_AIOSTREAMS_URL] == base_url
            assert created["data"][CONF_MOVY_URL] == ""
            assert created["data"][CONF_SCAN_INTERVAL] == 15
            assert created["data"][CONF_VERIFY_SSL] is False
            assert created["unique_id"] == base_url.lower()
            assert hass.requested_verify_ssl[-1] is False

            # Register created entry in hass
            entry = ConfigEntry(
                entry_id="entry-1",
                domain=DOMAIN,
                title=created["title"],
                data=created["data"],
                unique_id=created["unique_id"],
            )
            hass.config_entries.add_entry(entry)

            # 7. Duplicate unique_id aborts with already_configured (even with trailing slash / case diff)
            dup_flow = StremioStackConfigFlow()
            dup_flow.hass = hass
            with pytest.raises(AbortFlow) as exc_info:
                await dup_flow.async_step_user(
                    {
                        CONF_NAME: "Duplicate",
                        CONF_PROXY_URL: f"{base_url}/",
                        CONF_SCAN_INTERVAL: 10,
                        CONF_VERIFY_SSL: True,
                    }
                )
            assert exc_info.value.reason == "already_configured"

            # 8. OptionsFlow (validates HA 2025.12+ read-only config_entry compatibility!)
            opt_flow = StremioStackConfigFlow.async_get_options_flow(entry)
            assert isinstance(opt_flow, StremioStackOptionsFlowHandler)

            opt_form = await opt_flow.async_step_init(None)
            assert opt_form["type"] == "form"
            assert opt_form["step_id"] == "init"

            opt_err = await opt_flow.async_step_init(
                {
                    CONF_AIOSTREAMS_URL: "bad-url",
                    CONF_MOVY_URL: "ftp://bad",
                    CONF_SCAN_INTERVAL: 2,
                    CONF_VERIFY_SSL: True,
                }
            )
            assert opt_err["errors"] == {
                CONF_AIOSTREAMS_URL: "invalid_url",
                CONF_MOVY_URL: "invalid_url",
                CONF_SCAN_INTERVAL: "invalid_scan_interval",
            }

            # Clear AIOStreams URL, add Movy URL, update interval to 30
            opt_saved = await opt_flow.async_step_init(
                {
                    CONF_AIOSTREAMS_URL: "",
                    CONF_MOVY_URL: f"{base_url}/",
                    CONF_SCAN_INTERVAL: 30,
                    CONF_VERIFY_SSL: True,
                }
            )
            assert opt_saved["type"] == "create_entry"
            entry.options = opt_saved["data"]
            merged = get_entry_config(entry)
            assert merged.aiostreams_url is None
            assert merged.movy_url == base_url
            assert merged.scan_interval == 30
            assert merged.verify_ssl is True

            # Verify OptionsFlow also works when instantiated with no args & HA injects config_entry
            ha_opt_flow = StremioStackOptionsFlowHandler()
            ha_opt_flow._ha_injected_entry = entry
            ha_opt_form = await ha_opt_flow.async_step_init(None)
            assert ha_opt_form["type"] == "form"

            # 9. Reconfigure flow (keeping same proxy_url succeeds & reloads)
            reconf = StremioStackConfigFlow()
            reconf.hass = hass
            reconf.context = {"entry_id": entry.entry_id}
            reconf_form = await reconf.async_step_reconfigure(None)
            assert reconf_form["type"] == "form"
            assert reconf_form["step_id"] == "reconfigure"

            reconf_done = await reconf.async_step_reconfigure(
                {
                    CONF_NAME: "Renamed Stack",
                    CONF_PROXY_URL: base_url,
                    CONF_AIOSTREAMS_URL: base_url,
                    CONF_MOVY_URL: base_url,
                    CONF_SCAN_INTERVAL: 12,
                    CONF_VERIFY_SSL: True,
                }
            )
            assert reconf_done["type"] == "abort"
            assert reconf_done["reason"] == "reconfigure_successful"
            assert entry.title == "Renamed Stack"
            assert entry.options == {}
            assert entry.entry_id in hass.config_entries.reloaded_entry_ids

            # Reconfigure collision with a second entry aborts with already_configured
            async with _run_http_server(app) as second_url:
                entry2 = ConfigEntry(
                    entry_id="entry-2",
                    domain=DOMAIN,
                    title="Second Stack",
                    data={CONF_NAME: "Second", CONF_PROXY_URL: second_url},
                    unique_id=second_url.lower(),
                )
                hass.config_entries.add_entry(entry2)
                reconf_dup = StremioStackConfigFlow()
                reconf_dup.hass = hass
                reconf_dup.context = {"entry_id": entry.entry_id}
                dup_abort = await reconf_dup.async_step_reconfigure(
                    {
                        CONF_NAME: "Conflict",
                        CONF_PROXY_URL: second_url,
                        CONF_SCAN_INTERVAL: 10,
                        CONF_VERIFY_SSL: True,
                    }
                )
                assert dup_abort["type"] == "abort"
                assert dup_abort["reason"] == "already_configured"

            # Reconfigure with missing entry_id aborts cleanly
            reconf_missing = StremioStackConfigFlow()
            reconf_missing.hass = hass
            reconf_missing.context = {"entry_id": "non-existent"}
            missing_abort = await reconf_missing.async_step_reconfigure(None)
            assert missing_abort == {"type": "abort", "reason": "reconfigure_failed"}

    asyncio.run(_run())


def test_config_flow_timeout_and_unexpected_error(monkeypatch: pytest.MonkeyPatch) -> None:
    async def _run() -> None:
        async with aiohttp.ClientSession() as session:
            hass = HomeAssistant(session=session)
            flow = StremioStackConfigFlow()
            flow.hass = hass

            async def _raise_timeout(self: Any) -> Any:
                raise StremioStackTimeoutError("slow proxy")

            monkeypatch.setattr(StremioStackApiClient, "async_validate_proxy", _raise_timeout)
            res_to = await flow.async_step_user(
                {
                    CONF_NAME: "Timeout Test",
                    CONF_PROXY_URL: "http://127.0.0.1:8888",
                    CONF_SCAN_INTERVAL: 10,
                    CONF_VERIFY_SSL: True,
                }
            )
            assert res_to["errors"] == {"base": "timeout"}

            async def _raise_boom(self: Any) -> Any:
                raise RuntimeError("boom")

            monkeypatch.setattr(StremioStackApiClient, "async_validate_proxy", _raise_boom)
            res_unk = await flow.async_step_user(
                {
                    CONF_NAME: "Boom Test",
                    CONF_PROXY_URL: "http://127.0.0.1:8888",
                    CONF_SCAN_INTERVAL: 10,
                    CONF_VERIFY_SSL: True,
                }
            )
            assert res_unk["errors"] == {"base": "unknown"}

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# Group E — Entities, Outage Availability, Button & Unload Cleanup
# ---------------------------------------------------------------------------


def test_entities_availability_attributes_button_and_unload() -> None:
    async def _run() -> None:
        server_state: dict[str, Any] = {
            "proxy_up": True,
            "aio_up": True,
            "movy_up": True,
            "payload": _make_metrics_payload(
                uptime_sec=420,
                br_streams=[
                    {
                        "id": "br-1",
                        "mode": "multi-range",
                        "filename": "Inception.2010.1080p.mp4",
                        "host": "ams-dl-02.easynews.com",
                        "bytesSent": 100 * 1024 * 1024,
                        "totalSize": 2 * 1024**3,
                        "speedBytesPerSec": 25_000_000,
                        "concurrency": 5,
                        "cacheHits": 20,
                        "chunksFetched": 25,
                    }
                ],
                hls_streams=[
                    {
                        "id": "hls-1",
                        "mode": "hls",
                        "filename": "Always.Sunny.S16E01.2160p-Movy-Miami.m3u8",
                        "host": "cdn.goldenkite.test",
                        "bytesSent": 40 * 1024 * 1024,
                        "segmentsServed": 8,
                        "cacheHits": 6,
                        "prefetchAhead": 4,
                        "speedBytesPerSec": 5_000_000,
                    }
                ],
                br_total_streams=3,
                hls_total_streams=5,
                dash_total_streams=1,
                br_bytes=1 * 1024**3,
                hls_bytes=512 * 1024**2,
                dash_bytes=256 * 1024**2,
                br_cache_used=48 * 1024**2,
                br_cache_max=128 * 1024**2,
                br_cache_entries=12,
                br_hits=30,
                br_misses=10,
                hls_cached_segs=8,
                hls_cached_bytes=16 * 1024**2,
                hls_playlists=2,
                hls_hits=18,
                hls_misses=2,
                dash_manifests=1,
                dash_segments=9,
                hosts={"ams-dl-02.easynews.com": {"target": 2, "inFlight": 1, "backoffs": 3}},
            ),
        }

        async def handle_metrics(_r: web.Request) -> web.StreamResponse:
            if not server_state["proxy_up"]:
                return web.Response(status=503, text="proxy down")
            return web.json_response(server_state["payload"])

        async def handle_aio(_r: web.Request) -> web.StreamResponse:
            if not server_state["aio_up"]:
                return web.Response(status=502, text="aio down")
            return web.json_response({"success": True, "data": {"version": "2.38.1"}})

        async def handle_movy(_r: web.Request) -> web.StreamResponse:
            if not server_state["movy_up"]:
                return web.Response(status=503, text="movy down")
            return web.json_response({"status": "ok", "version": "1.3.0"})

        app = web.Application()
        app.router.add_get("/metrics", handle_metrics)
        app.router.add_get("/api/v1/status", handle_aio)
        app.router.add_get("/health", handle_movy)

        async with _run_http_server(app) as base_url, aiohttp.ClientSession() as session:
            hass = HomeAssistant(session=session)
            entry = ConfigEntry(
                entry_id="stack-main",
                domain=DOMAIN,
                title="My Stremio",
                data={
                    CONF_NAME: "My Stremio",
                    CONF_PROXY_URL: base_url,
                    CONF_AIOSTREAMS_URL: base_url,
                    CONF_MOVY_URL: base_url,
                    CONF_SCAN_INTERVAL: 10,
                    CONF_VERIFY_SSL: True,
                },
                unique_id=base_url.lower(),
            )
            hass.config_entries.add_entry(entry)

            sensors, bsensors, buttons = await _setup_all_entities(hass, entry)
            assert len(sensors) == 9
            assert len(bsensors) == 5
            assert len(buttons) == 1

            # Shared DeviceInfo & unique_ids across all 15 entities
            all_entities = list(sensors.values()) + list(bsensors.values()) + list(buttons.values())
            unique_ids = [e.unique_id for e in all_entities]
            assert len(unique_ids) == len(set(unique_ids))
            for e in all_entities:
                assert e.device_info["identifiers"] == {(DOMAIN, "stack-main")}
                assert e.device_info["configuration_url"] == f"{base_url}/status"
                attrs = getattr(e, "extra_state_attributes", None)
                json.dumps(attrs)  # Must be 100% JSON-serializable

            # Verify live active values
            assert sensors["active_streams"].available is True
            assert sensors["active_streams"].native_value == 2
            assert sensors["now_playing"].native_value == (
                "Inception.2010.1080p.mp4, Always.Sunny.S16E01.2160p-Movy-Miami.m3u8"
            )
            assert sensors["live_throughput"].native_value == 240.0
            assert sensors["total_data_accelerated"].native_value == 1.75
            assert sensors["ram_buffer_used"].native_value == 64.0
            assert sensors["ram_buffer_used"].extra_state_attributes["ram_pct"] == 50.0
            assert sensors["cache_hit_ratio"].native_value == 80.0
            assert sensors["total_streams_served"].native_value == 9
            assert sensors["proxy_uptime"].native_value == 420
            assert sensors["host_backoffs"].native_value == 3

            assert bsensors["streaming"].is_on is True
            assert bsensors["proxy_online"].is_on is True
            assert bsensors["aiostreams_online"].is_on is True
            assert bsensors["movy_online"].is_on is True
            assert bsensors["upstream_rate_limited"].is_on is True

            # Proxy goes offline while AIOStreams & Movy stay online!
            server_state["proxy_up"] = False
            coordinator: StremioStackCoordinator = hass.data[DOMAIN][entry.entry_id]
            await buttons["refresh_metrics"].async_press()
            assert coordinator.refresh_count == 2

            # Connectivity sensors remain AVAILABLE so automations trigger on -> off
            assert bsensors["proxy_online"].available is True
            assert bsensors["proxy_online"].is_on is False
            assert bsensors["proxy_online"].extra_state_attributes["last_error"]
            assert bsensors["aiostreams_online"].available is True
            assert bsensors["aiostreams_online"].is_on is True
            assert bsensors["movy_online"].available is True
            assert bsensors["movy_online"].is_on is True

            # Proxy metric sensors & streaming/rate-limit go UNAVAILABLE (no fake 0s for total_increasing!)
            for key, sensor in sensors.items():
                assert sensor.available is False, f"{key} should be unavailable when proxy is offline"
                assert sensor.native_value is None
            assert bsensors["streaming"].available is False
            assert bsensors["streaming"].is_on is None
            assert bsensors["upstream_rate_limited"].available is False
            assert bsensors["upstream_rate_limited"].is_on is None
            assert buttons["refresh_metrics"].available is True

            # Proxy recovers -> everything comes back online seamlessly
            server_state["proxy_up"] = True
            await buttons["refresh_metrics"].async_press()
            assert bsensors["proxy_online"].is_on is True
            assert sensors["total_data_accelerated"].available is True
            assert sensors["total_data_accelerated"].native_value == 1.75

            # Optional URLs omitted -> aiostreams_online & movy_online are NOT created
            entry_min = ConfigEntry(
                entry_id="stack-min",
                domain=DOMAIN,
                title="Proxy Only",
                data={CONF_NAME: "Proxy Only", CONF_PROXY_URL: base_url},
                unique_id=f"{base_url.lower()}-min",
            )
            _, min_bsensors, _ = await _setup_all_entities(hass, entry_min)
            assert set(min_bsensors.keys()) == {
                "streaming",
                "proxy_online",
                "upstream_rate_limited",
            }

            # Unload cleans up hass.data[DOMAIN] cleanly
            assert await async_unload_entry(hass, entry) is True
            assert entry.entry_id not in hass.data[DOMAIN]
            assert await async_unload_entry(hass, entry_min) is True
            assert DOMAIN not in hass.data

    asyncio.run(_run())


def test_total_outage_at_boot_still_sets_up_connectivity_sensors() -> None:
    async def _run() -> None:
        dead_url = f"http://127.0.0.1:{_find_free_port()}"
        async with aiohttp.ClientSession() as session:
            hass = HomeAssistant(session=session)
            entry = ConfigEntry(
                entry_id="boot-offline",
                domain=DOMAIN,
                title="Offline Stack",
                data={
                    CONF_NAME: "Offline Stack",
                    CONF_PROXY_URL: dead_url,
                    CONF_AIOSTREAMS_URL: dead_url,
                    CONF_MOVY_URL: dead_url,
                },
                unique_id=dead_url,
            )
            sensors, bsensors, buttons = await _setup_all_entities(hass, entry)
            assert bsensors["proxy_online"].available is True
            assert bsensors["proxy_online"].is_on is False
            assert bsensors["aiostreams_online"].available is True
            assert bsensors["aiostreams_online"].is_on is False
            assert bsensors["movy_online"].available is True
            assert bsensors["movy_online"].is_on is False
            assert sensors["total_data_accelerated"].available is False
            assert buttons["refresh_metrics"].available is True
            assert await async_unload_entry(hass, entry) is True

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# Group F — Diagnostics Redaction
# ---------------------------------------------------------------------------


def test_diagnostics_redacts_secrets_and_url_credentials() -> None:
    async def _run() -> None:
        async def handle_err(_r: web.Request) -> web.StreamResponse:
            return web.Response(
                status=500, text="failed?token=supersecret123&api_password=pw999"
            )

        app = web.Application()
        app.router.add_get("/metrics", handle_err)
        async with _run_http_server(app) as base_url, aiohttp.ClientSession() as session:
            hass = HomeAssistant(session=session)
            entry = ConfigEntry(
                entry_id="diag-entry",
                domain=DOMAIN,
                title="Diag Stack",
                data={
                    CONF_NAME: "Diag Stack",
                    CONF_PROXY_URL: base_url,
                    "api_password": "never-leak-this-password",
                    "secret_key": "deadbeef1234",
                },
                options={
                    CONF_AIOSTREAMS_URL: "https://user:topsecret@aio.example.org/app",
                },
                unique_id=base_url,
            )
            await async_setup_entry(hass, entry)
            # Inject an error string containing query-string secrets to test scrubbing
            coord: StremioStackCoordinator = hass.data[DOMAIN][entry.entry_id]
            coord.data = parse_proxy_metrics(
                _make_metrics_payload(),
                ServiceHealth(
                    online=False,
                    error="HTTP 401 from https://proxy.example.org/metrics?api_password=leakme&token=tok99",
                ),
            )

            diag = await async_get_config_entry_diagnostics(hass, entry)
            dumped = json.dumps(diag)
            assert "never-leak-this-password" not in dumped
            assert "deadbeef1234" not in dumped
            assert "topsecret" not in dumped
            assert "leakme" not in dumped
            assert "tok99" not in dumped
            assert diag["entry"]["data"]["api_password"] == "**REDACTED**"
            assert diag["entry"]["options"][CONF_AIOSTREAMS_URL] == "https://aio.example.org/app"

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# Group G — HACS & Hassfest Static Compliance + Zero-Secret Audit
# ---------------------------------------------------------------------------


def test_hacs_and_hassfest_compliance_and_zero_secrets() -> None:
    hacs_path = REPO_ROOT / "hacs.json"
    assert hacs_path.is_file(), "hacs.json missing at repository root"
    hacs = json.loads(hacs_path.read_text(encoding="utf-8"))
    assert hacs["name"] == "Stremio Stack"
    assert re.match(r"^\d{4}\.\d+\.\d+$", hacs["homeassistant"])

    manifest_path = COMP_DIR / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    keys = list(manifest.keys())
    assert keys[0] == "domain"
    assert keys[1] == "name"
    assert keys[2:] == sorted(keys[2:]), f"manifest.json keys not Hassfest-sorted: {keys}"
    assert manifest["domain"] == DOMAIN
    assert manifest["config_flow"] is True
    assert manifest["requirements"] == []
    assert manifest["iot_class"] == "local_polling"
    assert manifest["integration_type"] == "service"
    assert re.match(r"^\d+\.\d+\.\d+$", manifest["version"])

    strings = json.loads((COMP_DIR / "strings.json").read_text(encoding="utf-8"))
    en_trans = json.loads(
        (COMP_DIR / "translations" / "en.json").read_text(encoding="utf-8")
    )
    assert strings == en_trans, "strings.json and translations/en.json must match identically"

    # Verify every entity translation_key exists in strings.json
    for desc in SENSOR_DESCRIPTIONS:
        assert desc.translation_key in strings["entity"]["sensor"]
    for desc in (
        STREAMING_DESCRIPTION,
        PROXY_ONLINE_DESCRIPTION,
        AIOSTREAMS_ONLINE_DESCRIPTION,
        MOVY_ONLINE_DESCRIPTION,
        UPSTREAM_RATE_LIMITED_DESCRIPTION,
    ):
        assert desc.translation_key in strings["entity"]["binary_sensor"]
    assert REFRESH_BUTTON_DESCRIPTION.translation_key in strings["entity"]["button"]

    # Verify all error & abort keys referenced in config_flow.py exist in strings.json
    for err_key in (
        "cannot_connect",
        "invalid_response",
        "invalid_scan_interval",
        "invalid_url",
        "timeout",
        "unknown",
    ):
        assert err_key in strings["config"]["error"]
    for abort_key in ("already_configured", "reconfigure_failed", "reconfigure_successful"):
        assert abort_key in strings["config"]["abort"]
    for opt_err_key in ("invalid_scan_interval", "invalid_url"):
        assert opt_err_key in strings["options"]["error"]

    # Zero personal domains, personal LAN IPs, UUIDs, or secrets in hacs.json / custom_components
    allowed_example_ips = {"192.168.1.50", "127.0.0.1", "0.0.0.0"}
    uuid_re = re.compile(
        r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b",
        re.IGNORECASE,
    )
    hex_secret_re = re.compile(r"\b[0-9a-f]{40,}\b", re.IGNORECASE)
    duckdns_re = re.compile(r"([a-z0-9-]+)\.duckdns\.org", re.IGNORECASE)
    ipv4_re = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
    secret_env_re = re.compile(
        r"(?:DUCKDNS_TOKEN|PROXY_PASSWORD|AIOSTREAMS_SECRET_KEY|ACCESS_KEY)=\S+"
    )
    files_to_scan = [hacs_path] + list(COMP_DIR.rglob("*"))
    for path in files_to_scan:
        if not path.is_file() or "__pycache__" in path.parts:
            continue
        content = path.read_text(encoding="utf-8")
        assert not uuid_re.search(content), f"UUID found in {path}"
        assert not hex_secret_re.search(content), f"Hex secret found in {path}"
        assert not secret_env_re.search(content), f"Env secret found in {path}"
        for sub in duckdns_re.findall(content):
            assert sub.lower() == "example", f"Non-example DuckDNS subdomain {sub!r} in {path}"
        for ip in ipv4_re.findall(content):
            assert ip in allowed_example_ips, f"Non-example IPv4 {ip!r} in {path}"


# ---------------------------------------------------------------------------
# Group H — Real End-to-End Test Against Compiled Node multibyte-proxy
# ---------------------------------------------------------------------------


def test_live_end_to_end_against_real_multibyte_proxy() -> None:
    proxy_dist = REPO_ROOT / "multibyte-proxy" / "dist" / "server.js"
    if not proxy_dist.is_file():
        pytest.skip("multibyte-proxy/dist/server.js not built yet")

    async def _run() -> None:
        seg0 = b"\x47" + os.urandom(32 * 1024 - 1)
        seg1 = b"\x47" + os.urandom(32 * 1024 - 1)
        dash_init = os.urandom(8 * 1024)
        dash_seg = os.urandom(24 * 1024)

        async def h_master(_r: web.Request) -> web.StreamResponse:
            return web.Response(
                text="#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\nmedia.m3u8\n",
                content_type="application/vnd.apple.mpegurl",
            )

        async def h_media(_r: web.Request) -> web.StreamResponse:
            return web.Response(
                text="#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg0.ts\n#EXTINF:6.0,\nseg1.ts\n#EXT-X-ENDLIST\n",
                content_type="application/vnd.apple.mpegurl",
            )

        async def h_seg0(_r: web.Request) -> web.StreamResponse:
            return web.Response(body=seg0, content_type="video/mp2t")

        async def h_seg1(_r: web.Request) -> web.StreamResponse:
            return web.Response(body=seg1, content_type="video/mp2t")

        async def h_mpd(_r: web.Request) -> web.StreamResponse:
            return web.Response(
                text=(
                    '<?xml version="1.0"?>'
                    '<MPD type="static"><BaseURL>/dash/media/</BaseURL>'
                    '<Period><AdaptationSet><Representation>'
                    '<SegmentTemplate initialization="init.webm" media="1.webm"/>'
                    "</Representation></AdaptationSet></Period></MPD>"
                ),
                content_type="application/dash+xml",
            )

        async def h_dash_init(_r: web.Request) -> web.StreamResponse:
            return web.Response(body=dash_init, content_type="video/webm")

        async def h_dash_seg(_r: web.Request) -> web.StreamResponse:
            return web.Response(body=dash_seg, content_type="video/webm")

        origin_app = web.Application()
        origin_app.router.add_get("/hls/master.m3u8", h_master)
        origin_app.router.add_get("/hls/media.m3u8", h_media)
        origin_app.router.add_get("/hls/seg0.ts", h_seg0)
        origin_app.router.add_get("/hls/seg1.ts", h_seg1)
        origin_app.router.add_get("/dash/manifest.mpd", h_mpd)
        origin_app.router.add_get("/dash/media/init.webm", h_dash_init)
        origin_app.router.add_get("/dash/media/1.webm", h_dash_seg)

        proxy_port = _find_free_port()
        api_pass = "ha-e2e-test-pass"
        env = {
            **os.environ,
            "PORT": str(proxy_port),
            "API_PASSWORD": api_pass,
            "PROXY_MAX_RAM_MB": "64",
        }

        proc = subprocess.Popen(
            ["node", str(proxy_dist)],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        proxy_base = f"http://127.0.0.1:{proxy_port}"

        try:
            async with _run_http_server(origin_app) as origin_base, aiohttp.ClientSession() as session:
                # Wait for real Node multibyte-proxy to start listening
                deadline = time.monotonic() + 8.0
                while True:
                    try:
                        async with session.get(f"{proxy_base}/health") as r:
                            if r.status == 200:
                                break
                    except aiohttp.ClientError:
                        pass
                    if time.monotonic() > deadline:
                        raise TimeoutError("multibyte-proxy failed to start in time")
                    await asyncio.sleep(0.1)

                # Generate real encrypted MediaFlow URLs for HLS & DASH
                async with session.post(
                    f"{proxy_base}/generate_urls",
                    json={
                        "mediaflow_proxy_url": proxy_base,
                        "api_password": api_pass,
                        "urls": [
                            {
                                "endpoint": "/proxy/stream",
                                "filename": "Live.HLS.Show.S01E01.1080p-Movy.m3u8",
                                "destination_url": f"{origin_base}/hls/master.m3u8",
                            },
                            {
                                "endpoint": "/proxy/stream",
                                "filename": "Live.DASH.Show.S01E02.1080p-Movy.mpd",
                                "destination_url": f"{origin_base}/dash/manifest.mpd",
                            },
                        ],
                    },
                ) as gen_resp:
                    assert gen_resp.status == 200
                    gen_data = await gen_resp.json()
                    hls_master_url, dash_mpd_url = gen_data["urls"]

                # Stream HLS through real multibyte-proxy using Range: bytes=0- (mpv/Stremio style)
                async with session.get(hls_master_url) as r:
                    master_txt = await r.text()
                media_url = next(l.strip() for l in master_txt.splitlines() if l.strip().startswith("http"))
                async with session.get(media_url) as r:
                    media_txt = await r.text()
                seg_urls = [l.strip() for l in media_txt.splitlines() if l.strip().startswith("http")]
                async with session.get(seg_urls[0], headers={"Range": "bytes=0-"}) as r:
                    assert r.status == 206
                    assert await r.read() == seg0
                await asyncio.sleep(0.1)
                async with session.get(seg_urls[1], headers={"Range": "bytes=0-"}) as r:
                    assert r.status == 206
                    assert await r.read() == seg1

                # Stream DASH through real multibyte-proxy
                async with session.get(dash_mpd_url) as r:
                    mpd_xml = await r.text()
                m = re.search(r"<BaseURL>([^<]+)</BaseURL>", mpd_xml)
                assert m is not None
                base_prefix = m.group(1)
                async with session.get(f"{base_prefix}init.webm") as r:
                    assert r.status == 200
                    assert await r.read() == dash_init
                async with session.get(f"{base_prefix}1.webm") as r:
                    assert r.status == 200
                    assert await r.read() == dash_seg

                # Now run the actual HA ConfigFlow + entities against this live Node server!
                hass = HomeAssistant(session=session)
                flow = StremioStackConfigFlow()
                flow.hass = hass
                flow_res = await flow.async_step_user(
                    {
                        CONF_NAME: "Live Proxy",
                        CONF_PROXY_URL: proxy_base,
                        CONF_SCAN_INTERVAL: 10,
                        CONF_VERIFY_SSL: True,
                    }
                )
                assert flow_res["type"] == "create_entry"

                entry = ConfigEntry(
                    entry_id="live-e2e",
                    domain=DOMAIN,
                    title=flow_res["title"],
                    data=flow_res["data"],
                    unique_id=flow_res["unique_id"],
                )
                sensors, bsensors, _ = await _setup_all_entities(hass, entry)

                assert bsensors["proxy_online"].is_on is True
                assert bsensors["streaming"].is_on is True
                assert sensors["active_streams"].native_value == 2
                assert sensors["active_streams"].extra_state_attributes["hls_count"] == 1
                assert sensors["active_streams"].extra_state_attributes["dash_count"] == 1
                assert "Live.HLS.Show.S01E01.1080p-Movy.m3u8" in sensors["now_playing"].native_value
                assert "Live.DASH.Show.S01E02.1080p-Movy.mpd" in sensors["now_playing"].native_value
                assert sensors["ram_buffer_used"].native_value > 0
                assert sensors["cache_hit_ratio"].native_value >= 50.0
                assert sensors["total_streams_served"].native_value >= 2
                assert sensors["live_throughput"].native_value > 0
                assert await async_unload_entry(hass, entry) is True
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()

    asyncio.run(_run())
