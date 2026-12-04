"""Constants and URL utilities for the Stremio Stack integration."""

from __future__ import annotations

from urllib.parse import urlparse, urlunparse

DOMAIN = "stremio_stack"

CONF_NAME = "name"
CONF_PROXY_URL = "proxy_url"
CONF_AIOSTREAMS_URL = "aiostreams_url"
CONF_MOVY_URL = "movy_url"
CONF_SCAN_INTERVAL = "scan_interval"
CONF_VERIFY_SSL = "verify_ssl"

DEFAULT_NAME = "Stremio Stack"
DEFAULT_SCAN_INTERVAL = 10
MIN_SCAN_INTERVAL = 5
MAX_SCAN_INTERVAL = 300
DEFAULT_TIMEOUT = 8
DEFAULT_VERIFY_SSL = True

MAX_STATE_LENGTH = 255

PLATFORMS: tuple[str, ...] = ("sensor", "binary_sensor", "button")


def normalize_url(raw_url: str | None) -> str:
    """Validate and normalize an HTTP(S) base URL.

    Strips leading/trailing whitespace and trailing slashes, and rejects URLs
    without an http/https scheme or hostname (or with query/fragment/whitespace).
    Raises ValueError on invalid input.
    """
    if raw_url is None or not isinstance(raw_url, str):
        raise ValueError("URL must be a string")

    cleaned = raw_url.strip()
    if not cleaned:
        raise ValueError("URL cannot be empty")

    if any(ch.isspace() for ch in cleaned):
        raise ValueError("URL cannot contain whitespace")

    parsed = urlparse(cleaned)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise ValueError("URL must use http:// or https://")

    if not parsed.hostname:
        raise ValueError("URL must include a hostname")

    # Validate port if present (accessing parsed.port raises ValueError on bad port)
    try:
        port = parsed.port
    except ValueError as err:
        raise ValueError("URL contains an invalid port") from err

    if port is not None and not (1 <= port <= 65535):
        raise ValueError("URL port out of range")

    if parsed.query or parsed.fragment:
        raise ValueError("Base URL should not include query parameters or fragments")

    path = (parsed.path or "").rstrip("/")

    # Rebuild normalized netloc (lowercase host, preserve IPv6 brackets and credentials if any)
    host = parsed.hostname.lower()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"

    userinfo = ""
    if parsed.username is not None:
        userinfo = parsed.username
        if parsed.password is not None:
            userinfo = f"{userinfo}:{parsed.password}"
        userinfo = f"{userinfo}@"

    port_suffix = f":{port}" if port is not None else ""
    netloc = f"{userinfo}{host}{port_suffix}"

    return urlunparse((scheme, netloc, path, "", "", ""))


def redact_url_credentials(raw_url: str | None) -> str | None:
    """Strip any embedded credentials or query string from a URL for diagnostics."""
    if not raw_url:
        return raw_url
    try:
        parsed = urlparse(raw_url)
        if not parsed.hostname:
            return raw_url
        host = parsed.hostname
        if ":" in host and not host.startswith("["):
            host = f"[{host}]"
        port = parsed.port
        netloc = f"{host}:{port}" if port is not None else host
        return urlunparse((parsed.scheme, netloc, parsed.path, "", "", ""))
    except ValueError:
        return "**REDACTED**"
