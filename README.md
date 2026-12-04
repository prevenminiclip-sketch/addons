# Movy + AIOStreams + Standalone Multibyte Proxy Stack

Complete self-hosted Stremio streaming stack for **Portainer / Docker** with:
1. **AIOStreams** (`:3080`) — Unified Stremio content finder, filterer, deduplicator, and formatter for **Premiumize**, **Easynews**, and **Movy** (uses port `3080` so port `3000` stays free for Grafana / Solar Assistant).
2. **Standalone Multibyte Proxy** (`:8888`) — MediaFlow-compatible **Multi-Connection Byte-Range & HLS Stream Accelerator** that splits progressive `.mkv`/`.mp4` streams (Premiumize, Easynews) across parallel TCP range connections into a bounded RAM ring buffer, and prefetches HLS segments ahead of playback (Movy).
3. **Movy Modular Addon** (`:7000`) — Direct 4K/1080p HLS streams from Movy, Hexa, MovieBox, and Rivestream with AIOStreams-optimized filenames, sizes, and `/raw/` mode.
4. **Caddy Auto-SSL** (`:443`) — Automatic **DuckDNS DNS-01 wildcard HTTPS** (`*.your-domain.duckdns.org`) without touching port 80 (safe alongside Solar Assistant, Home Assistant, Pi-hole).

---

## Architecture Overview

```text
Stremio (TV / Mobile / Desktop / Web)
   │
   ├── Queries catalog/streams ──► https://<DOMAIN>        (Caddy :443 ➔ AIOStreams :3080)
   │                                  ├── Premiumize addons (Torrentio, Comet, MediaFusion...)
   │                                  ├── Easynews addons   (Easynews / Easynews++)
   │                                  └── Movy Custom Addon ──► http://127.0.0.1:7000/raw/movy/manifest.json
   │
   └── Streams video ────────────► https://proxy.<DOMAIN>  (Caddy :443 ➔ Multibyte Proxy :8888)
                                      ├── Premiumize & Easynews (.mkv/.mp4)
                                      │     └─► 5x Parallel Byte-Range Connections (4 MB chunks, 128 MB RAM cap)
                                      │         + Small-range fast-path (MKV Cues / MP4 moov)
                                      │         + Adaptive backoff on HTTP 429/503 (Easynews safe)
                                      └── Movy / Direct HLS (.m3u8)
                                            └─► Multi-Connection HLS Segment Prefetcher (4 segments ahead)
```

---

## 1-Click Portainer Deployment

> For the complete step-by-step fresh-server guide (including Ranked Stream Expressions, emoji-free formatter templates, Stremio addon ordering, and disaster recovery), see [`INSTALL.md`](INSTALL.md).

### Step 1: Generate Required Secrets
You need two secrets before deploying:
1. **`AIOSTREAMS_SECRET_KEY`** (64-character hex string — never change after first run):
   * Linux/macOS: `openssl rand -hex 32`
   * PowerShell: `-join ((0..31) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })`
2. **`PROXY_PASSWORD`** (any strong secret password shared between AIOStreams and Multibyte Proxy).

### Step 2: Deploy the Stack in Portainer
1. Open **Portainer** ➔ **Stacks** ➔ **Add stack** (name: `stremio-stack`).
2. Paste the contents of [`portainer-stack.yml`](portainer-stack.yml) into the Web editor.
3. Add these **Environment Variables** in Portainer:
   * `DOMAIN` = `your-subdomain.duckdns.org`
   * `DUCKDNS_TOKEN` = your token from [duckdns.org](https://www.duckdns.org)
   * `AIOSTREAMS_SECRET_KEY` = your 64-char hex key from Step 1
   * `PROXY_PASSWORD` = your chosen proxy password
   * *(Optional)* `AIOSTREAMS_AUTH` = `admin:yourpassword` (protects AIOStreams dashboard)
4. Click **Deploy the stack**.

Because DuckDNS automatically resolves all subdomains (`*.your-subdomain.duckdns.org`) to your IP, Caddy provisions a wildcard Let's Encrypt certificate over DNS-01 (port 80 untouched) and exposes:
* **AIOStreams**: `https://your-subdomain.duckdns.org`
* **Multibyte Proxy Live Status**: `https://proxy.your-subdomain.duckdns.org/status`
* **Movy Diagnostics**: `https://movy.your-subdomain.duckdns.org/debug`

---

## Configuring AIOStreams (Premiumize + Easynews + Movy + Multibyte Proxy)

Open `https://your-subdomain.duckdns.org` in your browser:

### 1. Add Your Services (Premiumize & Easynews)
Under **Services**:
* Enable **Premiumize** and paste your Premiumize API key.
* Enable **Easynews** and enter your Easynews username & password.

### 2. Add Movy as a Custom Addon Source
Under **Addons** ➔ **Custom Addon** (paste one of these internal loopback URLs for 0ms local lookup):
* **Movy only (Recommended)**:
  ```text
  http://127.0.0.1:7000/raw/movy/manifest.json
  ```
* **All direct providers (Movy + Hexa 4K + MovieBox + Rivestream)**:
  ```text
  http://127.0.0.1:7000/raw/manifest.json
  ```
*(Why `/raw/`? It emits clean upstream `.m3u8` URLs with `proxyHeaders`, `behaviorHints.filename`, and `behaviorHints.videoSize` so AIOStreams parses resolution/HDR/Atmos/size accurately and hands playback straight to Multibyte Proxy with zero double-hop. Even if you use `/movy/manifest.json` instead, Multibyte Proxy automatically unwraps Movy's `/proxy/hls` URLs to prevent double-proxying.)*

### 3. Enable the Standalone Multibyte Proxy for Premiumize, Easynews & Movy
Under **Proxy**:
* **Enable Proxy**: `On`
* **Proxy Service**: **MediaFlow**
* **URL** & **Public URL** (must both use the public HTTPS proxy domain — do **not** use `http://127.0.0.1:8888`, which AIOStreams' SSRF check rejects):
  ```text
  https://proxy.your-subdomain.duckdns.org
  ```
* **Credentials / API Password**: exact value of your `PROXY_PASSWORD` env var.
* **Proxied Services / Addons**: select **Premiumize**, **Easynews**, and **Movy** (or leave unselected / select **All** to accelerate every stream).

### 4. Save & Install into Stremio
Click **Save & Install** in AIOStreams and install the generated Stremio addon link.

While playing a stream in Stremio, open `https://proxy.your-subdomain.duckdns.org/status` to watch live active connections, real-time MB/s speed, RAM ring buffer fill, cache hit ratio, and per-host adaptive concurrency.

---

## Tuning Multibyte Proxy (Environment Variables)

Defaults use the **Balanced Profile** (safe for Raspberry Pi, NAS, and 2–4 GB RAM hosts):

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PROXY_CONCURRENCY` | `5` | Parallel TCP byte-range connections per active progressive stream |
| `PROXY_MAX_HOST_CONCURRENCY` | `6` | Hard cap on concurrent connections to a single upstream host |
| `PROXY_CHUNK_SIZE_MB` | `4` | Byte-range chunk size in MB (aligned for fast seek cache hits) |
| `PROXY_PREFETCH_CHUNKS` | `5` | Number of chunks prefetched ahead of playback cursor |
| `PROXY_MAX_RAM_MB` | `128` | Global shared RAM ring-buffer cap across all active streams |
| `PROXY_SMALL_RANGE_KB` | `1024` | Bounded range requests `<=` this size bypass fan-out (fast MKV Cues / MP4 `moov`) |
| `HLS_PREFETCH_AHEAD` | `4` | Upcoming HLS segments prefetched in parallel for Movy / M3U8 streams |
| `API_PASSWORD` | *(required)* | Shared secret for MediaFlow API authentication and AES-256-GCM token encryption |

> **Easynews Connection Safety:** If an upstream host ever responds with HTTP `429` or `503` or resets sockets under parallel load, the proxy automatically halves concurrency for that host (down to `1`), retries the chunk cleanly, and gradually recovers after sustained healthy chunks.

---

## Home Assistant Integration (HACS)

This repository includes a zero-dependency **Home Assistant Custom Integration** (`custom_components/stremio_stack`) grouped under a single **Stremio Stack** device with 9 metric sensors, up to 5 binary sensors (live streaming state, container connectivity, upstream rate-limit alerts), a manual refresh button, GUI Config/Options/Reconfigure flows, and redacted Diagnostics.

### Install via HACS (Recommended)
1. In Home Assistant, open **HACS** → **⋮ (top right)** → **Custom repositories**.
2. Add Repository URL `https://github.com/prevenminiclip-sketch/addons` with Category **Integration**, then click **Add**.
3. Search for **Stremio Stack** in HACS, click **Download**, and restart Home Assistant.
4. Go to **Settings → Devices & Services → + Add Integration → Stremio Stack**.
5. Enter your **Multibyte Proxy URL** (e.g., `http://<server-LAN-IP>:8888` or `https://proxy.<DOMAIN>`), plus optional **AIOStreams URL** (`:3080`) and **Movy Addon URL** (`:7000`).

### Manual Installation
Copy `custom_components/stremio_stack/` into your Home Assistant `<config>/custom_components/stremio_stack/` directory, restart Home Assistant, and add **Stremio Stack** under **Settings → Devices & Services**.

### Entities Provided
* **Sensors:** `Active streams`, `Now playing`, `Live throughput` (`Mbit/s`), `Total data accelerated` (`GB`), `RAM buffer used` (`MB`), `Cache hit ratio` (`%`), `Total streams served`, `Proxy uptime` (`s`), `Host backoffs`
* **Binary Sensors:** `Streaming`, `Multibyte Proxy online`, `AIOStreams online` *(optional)*, `Movy Addon online` *(optional)*, `Upstream rate limited`
* **Button:** `Refresh metrics`

---

## Direct Standalone Stremio Tabs (Optional)

You can still install Movy providers directly in Stremio without AIOStreams:
* **Movy**: `https://movy.your-subdomain.duckdns.org/movy/manifest.json`
* **Hexa (4K)**: `https://movy.your-subdomain.duckdns.org/hexa/manifest.json`
* **MovieBox**: `https://movy.your-subdomain.duckdns.org/moviebox/manifest.json`
* **Rivestream**: `https://movy.your-subdomain.duckdns.org/rivestream/manifest.json`
* **All Combined**: `https://movy.your-subdomain.duckdns.org/manifest.json`

---

## Repository Structure

```text
movy-stremio-addon/
├── hacs.json                       # HACS metadata for Home Assistant custom repository
├── custom_components/stremio_stack/ # HACS Home Assistant integration (sensors, binary sensors, button, config/options flow)
├── tests/                          # Automated pytest suite (edge cases + live Node proxy E2E)
├── INSTALL.md                      # Complete fresh-server installation & AIOStreams setup guide
├── AGENTS.md                       # Live architecture & troubleshooting runbook
├── portainer-stack.yml             # 1-Click 4-service Portainer stack (AIOStreams + Proxy + Movy + Caddy)
├── docker-compose.yml              # Local build full stack Compose
├── entrypoint-caddy.sh             # Wildcard DuckDNS DNS-01 SSL + path-fallback router
├── Dockerfile                      # Movy addon image (:7000)
├── Dockerfile.caddy                # Caddy + github.com/caddy-dns/duckdns image
├── multibyte-proxy/                # Standalone MediaFlow-compatible Multi-Byte-Range & HLS Proxy (:8888)
│   ├── Dockerfile
│   └── src/
│       ├── byte-range-accelerator.ts  # Parallel byte-range chunker, LRU RAM cache, adaptive 429 backoff
│       ├── hls-accelerator.ts         # Multi-connection HLS segment prefetcher & playlist rewriter
│       ├── mediaflow.ts               # /proxy/ip, /generate_urls, /proxy/stream, self-loop unwrap
│       ├── crypto.ts                  # AES-256-GCM URL tokens & timing-safe auth
│       ├── upstream.ts                # Keep-alive pooled HTTP/HTTPS client with auth-safe redirects
│       ├── dashboard.ts               # Live /status HTML dashboard
│       ├── server.ts                  # HTTP server (:8888)
│       └── test.ts                    # Automated integration test suite
└── src/                            # Movy Stremio Addon (:7000)
    ├── server.ts                   # Stremio v3 server + /raw/ AIOStreams mode + PUBLIC_BASE_URL
    ├── providers/                  # Movy, Hexa, MovieBox, Rivestream with AIOStreams filenames/sizes
    └── ...
```
