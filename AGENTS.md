# Stremio Self-Hosted Stack — Agent Context & Troubleshooting Guide

> **How to use this file:** Point any coding or browser agent to this file (`AGENTS.md`) when troubleshooting Stremio, AIOStreams, Movy, Multibyte Proxy, Caddy SSL, or Portainer. It documents the live architecture, exact configuration, known gotchas, and a step-by-step diagnostic runbook.
>
> **Security Note:** This file intentionally contains **NO secrets, passwords, API keys, or encrypted manifest tokens**. Retrieve live credentials safely from:
> - **Portainer** (`https://192.168.121.98:9443`) → `movy` stack → Environment variables (`DUCKDNS_TOKEN`, `AIOSTREAMS_SECRET_KEY`, `PROXY_PASSWORD`, `ACCESS_KEY`)
> - **AIOStreams Configure UI** (`https://my-easynews-plus.duckdns.org/stremio/configure`) using your saved UUID + config password.

---

## 1. Architecture Overview

All 4 containers run inside a single Portainer GitOps stack named **`movy`** on LAN host **`192.168.121.98`**, deployed from GitHub repo `https://github.com/prevenminiclip-sketch/addons.git` (branch `main`, compose file `docker-compose.yml`; `portainer-stack.yml` is the standalone Web-editor equivalent).

All containers use **`network_mode: "host"`** so they talk over `127.0.0.1` with minimal overhead.

> **Important Host Port Constraints:** Ports **`80`** and **`3000`** are intentionally left **untouched** on the host (used by Solar Assistant / Grafana). Caddy uses DuckDNS DNS-01 wildcard TLS on **`:443`** and sets `http_port 7080`. AIOStreams runs on **`:3080`**.

### Containers & Routing Table

| Container | Local Port | Public HTTPS URL | Purpose | Key Diagnostic / Health Endpoint |
| --- | --- | --- | --- | --- |
| `movy-caddy-ssl` | `:443` (`http_port 7080`) | `https://my-easynews-plus.duckdns.org` & `*.my-easynews-plus.duckdns.org` | Reverse proxy + automatic DuckDNS DNS-01 wildcard SSL | Container logs in Portainer |
| `aiostreams` | `:3080` | `https://my-easynews-plus.duckdns.org` | Stremio stream aggregator, ranker, formatter, and MediaFlow token issuer (`ghcr.io/viren070/aiostreams:latest`, v2.38.1+) | `https://my-easynews-plus.duckdns.org/api/v1/status` |
| `multibyte-proxy` | `:8888` | `https://proxy.my-easynews-plus.duckdns.org` | Standalone MediaFlow-compatible multi-connection byte-range (5x) & HLS prefetcher proxy | `https://proxy.my-easynews-plus.duckdns.org/status` (UI), `/metrics` (JSON), `/health` |
| `movy-stremio-addon` | `:7000` | `https://movy.my-easynews-plus.duckdns.org` | Direct HLS/HTTP stream scraper (Movy primary; Hexa, MovieBox, Rivestream backups) | `https://movy.my-easynews-plus.duckdns.org/<ACCESS_KEY>/debug` (UI + Playback Prober), `/health` |

*(Note: Portainer may also show an older inactive stack named `easyn`; it is unused and replaced by AIOStreams' built-in Easynews integration.)*

### Traffic Flow (End-to-End Playback)

1. **Stremio Client** requests streams from **AIOStreams** (`https://my-easynews-plus.duckdns.org/stremio/<UUID>/<encrypted>/stream/...`).
2. **AIOStreams** concurrently queries 4 internal/upstream sources:
   - **Movy** over local loopback: `http://127.0.0.1:7000/<ACCESS_KEY>/raw/movy/manifest.json` (`10000ms` timeout).
   - **Easynews Search** (built-in, API v3.0, `7000ms` timeout).
   - **Torrentio** (built-in, Premiumize, `7000ms` timeout).
   - **Comet** (built-in, Premiumize backup, `7000ms` timeout, P2P disabled).
3. **AIOStreams** ranks streams (**Movy → Easynews → PM**), formats cards (emoji-free), and rewrites playback URLs through **Multibyte Proxy** using AES-256-GCM MediaFlow tokens:
   - Movy HLS streams → `https://proxy.my-easynews-plus.duckdns.org/proxy/hls/manifest.m3u8?token=...`
   - Movy direct HTTP, Easynews, and Premiumize streams → `https://proxy.my-easynews-plus.duckdns.org/proxy/stream/<filename>?token=...`
4. **Multibyte Proxy** decrypts the token, fetches upstream with 5x parallel byte-range requests (4 MB chunks, 128 MB RAM ring buffer, adaptive per-host backoff) or HLS 4-segment lookahead prefetching, and streams cleanly to Stremio over HTTPS.

---

## 2. Portainer Stack Environment Variables (`movy` stack)

Defined in `docker-compose.yml`, `portainer-stack.yml`, and `.env.example`:

- `DOMAIN` (or `DUCKDNS_DOMAIN`): `my-easynews-plus.duckdns.org`
- `DUCKDNS_TOKEN`: DuckDNS API token (required for wildcard TLS via DNS-01)
- `AIOSTREAMS_SECRET_KEY`: 64-char hex secret used by AIOStreams to encrypt user configs
- `PROXY_PASSWORD`: Shared password between `multibyte-proxy` (`API_PASSWORD`) and AIOStreams MediaFlow Proxy credentials
- `ACCESS_KEY`: Optional path prefix securing `movy-stremio-addon` routes (`/<ACCESS_KEY>/...`). Must match the Movy addon URL configured inside AIOStreams!
- **Multibyte Proxy Balanced Profile Defaults** (safe for Pi / NAS / 2–4 GB RAM):
  - `PROXY_CONCURRENCY=5`
  - `PROXY_MAX_HOST_CONCURRENCY=6`
  - `PROXY_CHUNK_SIZE_MB=4`
  - `PROXY_PREFETCH_CHUNKS=5`
  - `PROXY_MAX_RAM_MB=128`
  - `HLS_PREFETCH_AHEAD=4`

---

## 3. AIOStreams Configuration Reference

- **Configure UI:** `https://my-easynews-plus.duckdns.org/stremio/configure`
- **Account UUID:** `27c8930d-1a04-49d2-b35b-bad0f56694cd` *(requires user's AIOStreams config password to unlock & save)*
- **Interface Mode:** `ADVANCED` *(required to view Sorting and Stream Expression settings)*
- **In-Place Updates:** Clicking **Save** updates the UUID config on disk (`PUT /api/v1/user`); **no Stremio reinstall is needed** unless AIOStreams explicitly prompts for one.

### Enabled Services & Addons
- **Services:** `Premiumize` (API key), `Easynews` (username + password)
- **Addons:**
  1. `Movy` (Custom URL: `http://127.0.0.1:7000/<ACCESS_KEY>/raw/movy/manifest.json`, timeout `10000ms`)
     - *Why `/raw/movy/`:* Returns raw upstream URLs + headers so AIOStreams parses 4K/HDR/Atmos metadata and avoids double-proxying through Movy's internal proxy before Multibyte Proxy.
     - *Expected UI quirk:* In the browser on AIOStreams → Addons, the browser console shows `ERR_CONNECTION_REFUSED` for `http://127.0.0.1:7000/...` because the browser runs on the user's PC, not the Docker host. Server-side fetches from the `aiostreams` container succeed over `network_mode: host`.
  2. `Easynews Search` (Built-in, API v3.0, timeout `7000ms`)
  3. `Torrentio` (Built-in, Premiumize, timeout `7000ms`)
  4. `Comet` (Built-in, Premiumize, `includeP2P: false`, `removeTrash: true`, timeout `7000ms`)

### Proxy Settings (MediaFlow-Compatible)
- **Enabled:** `true` | **Type:** `MediaFlow Proxy` (`mediaflow`)
- **URL & Public URL:** `https://proxy.my-easynews-plus.duckdns.org`
- **Credentials:** `<PROXY_PASSWORD>` (must match `PROXY_PASSWORD` in Portainer)
- **CRITICAL GOTCHA:** Never set the Proxy URL to `http://127.0.0.1:8888`. AIOStreams enforces a private-IP SSRF guard during its `/proxy/ip` check and rejects loopback (`HTTP 400: Failed to get Proxy public IP after 3 attempts`). Always use `https://proxy.my-easynews-plus.duckdns.org`.

### Stream Ordering (**Movy → Easynews → PM**)
Configured via **Filters → Stream Expression → Ranked Stream Expressions**:
1. `addon(streams, 'Movy')` → Score **`300`**
2. `type(streams, 'usenet')` → Score **`200`**
3. `type(streams, 'debrid')` → Score **`100`**

Configured via **Sorting → Global** (applies to Movies, Series, and Anime):
- `#1` **`Stream Expression Score`** (`desc`)
- `#2` `Cached` (`desc`)
- `#3` `Library` (`desc`)
- `#4` `Resolution` (`desc`)
- `#5` `Quality` (`desc`)
- Followed by `Stream Type`, `Regex Patterns`, `Visual Tag`, `Audio Tag`, `Audio Channel`, `Encode`, `Language`, `Subtitle`, `Size`.
- `Preferred Stream Types` is intentionally **empty**.

> **CRITICAL GOTCHA:** Do **NOT** use `Preferred Stream Types` (`http` / `usenet` / `debrid`) to order Movy first! Movy emits both HLS `.m3u8` streams (classified by AIOStreams as `live`) and direct non-HLS streams (classified as `http`). Sorting by `Stream Type` splits Movy mirrors across the top and bottom of the list. Using `addon(streams, 'Movy')` in Ranked Stream Expressions keeps ALL Movy streams unified at #1 (sorted 2160p → 1080p → 720p → 480p), ALL Easynews streams at #2, and ALL Premiumize streams (Torrentio + Comet merged together, cached `[PM+]` before uncached `[PM]`) at #3.

### Custom Emoji-Free Formatter (*Formatter* menu, customised from `gdrive`)

**Name Template:**
```text
{service.name::exists["{service.name}"||"{addon.name}"]}{service.name::exists::and::service.cached::isfalse[" (Uncached)"||""]}{stream.library[" (Library)"||""]}
{?{stream.resolution}?}
```

**Description Template:**
```text
{stream.visualTags::exists::or::stream.quality::exists::or::stream.encode::exists["Video: "||""]}{?{stream.visualTags::join(', ')}?}{stream.visualTags::exists::and::stream.quality::exists[" | "||""]}{?{stream.quality}?}{stream.visualTags::exists::and::stream.encode::exists::or::stream.quality::exists::and::stream.encode::exists[" | "||""]}{?{stream.encode}?}
{stream.audioTags::exists::or::stream.audioChannels::exists["Audio: "||""]}{?{stream.audioTags::join(', ')}?}{stream.audioTags::exists::and::stream.audioChannels::exists[" "||""]}{?{stream.audioChannels::join(', ')}?}
Size: {stream.size::>0["{stream.size::sbytes}"||"Unknown"]}{stream.bitrate::>0[" ({stream.bitrate::sbitrate})"||""]}{stream.duration::>0[" | {stream.duration::time}"||""]}{stream.seeders::>0[" | Seeders: {stream.seeders}"||""]}{? | {stream.indexer}?}
{stream.languages::exists["Lang: {stream.languages::join(', ')}"||""]}{stream.languages::exists::and::stream.subtitles::exists[" | "||""]}{stream.subtitles::exists["Sub: {stream.subtitles::join(', ')}"||""]}
{?{stream.message}?}
```

### Stremio Account Addons
- **AIOStreams** (`https://my-easynews-plus.duckdns.org/stremio/27c8930d-1a04-49d2-b35b-bad0f56694cd/.../manifest.json`) — Primary unified stream addon.
- **Torrentio PM** (`https://torrentio.strem.fun/.../manifest.json`) — Kept installed as an independent fallback if the home server is offline.
- Legacy unauthenticated `Movy` addon (`/movy/manifest.json`) was uninstalled.

---

## 4. Troubleshooting Runbook

When the user reports *"Stremio isn't working / buffering / missing streams"*, run these checks in order to pinpoint the exact failing layer in <2 minutes:

### Step 1 — Health & Container Triage
1. Check public HTTPS endpoints:
   - **AIOStreams:** `https://my-easynews-plus.duckdns.org/api/v1/status` (expect `HTTP 200` JSON)
   - **Multibyte Proxy:** `https://proxy.my-easynews-plus.duckdns.org/status` (expect live dashboard UI) and `/health`
   - **Movy Addon:** `https://movy.my-easynews-plus.duckdns.org/health` (expect `HTTP 200`, unauthenticated even when `ACCESS_KEY` is set)
2. If any fail over HTTPS, open **Portainer** (`https://192.168.121.98:9443`) → `movy` stack:
   - Verify all 4 containers (`aiostreams`, `multibyte-proxy`, `movy-stremio-addon`, `movy-caddy-ssl`) are **running / healthy**.
   - Check direct LAN ports if HTTPS fails: `:3080`, `:8888/status`, `:7000/health`.
   - Inspect container logs of whichever service is unhealthy or restarting.

### Step 2 — Diagnose by Symptom

#### A. All `*.my-easynews-plus.duckdns.org` URLs fail / SSL certificate errors / `web.stremio.com` hangs `[pending]`
- Inspect **`movy-caddy-ssl`** logs in Portainer.
- Verify `DOMAIN` (or `DUCKDNS_DOMAIN`) and `DUCKDNS_TOKEN` are set and valid in the Portainer `movy` stack.
- Verify DuckDNS IP still points to the user's current WAN IP and router forwards TCP **443** → `192.168.121.98:443`.
- Confirm nothing bound `:443` or `:7080` on the host.
- If a direct browser tab loads `https://my-easynews-plus.duckdns.org` fast, yet `https://web.stremio.com` holds requests `[pending]` in Chrome/Edge: allow **Local Network Access** in Chrome/Edge site permissions for `web.stremio.com`.

#### B. Movy streams are missing, empty, or returning `HTTP 401`
1. Open the built-in **Movy Diagnostics UI**:
   `https://movy.my-easynews-plus.duckdns.org/<ACCESS_KEY>/debug?id=tt0472954:16:1&type=series`
   *(Test baseline: "It's Always Sunny in Philadelphia" S16E01.)*
2. Check:
   - Did **Metadata resolution** return TMDB ID `2710` / IMDb `tt0472954`? (Uses Cinemeta `v3-cinemeta.strem.io` first, falling back to `db.wecollege.net`.)
   - What status/count did **Movy** (and backup providers **Hexa**, **MovieBox**, **Rivestream**) return?
   - Click **"Probe Stream Playback"** on the top stream to verify master `.m3u8`, audio playlist, and first video chunk (`READY_TO_PLAY` vs `MASTER_FAILED` / `AUDIO_FAILED` / `VIDEO_CHUNK_FAILED`).
3. If Diagnostics works but AIOStreams shows no Movy streams:
   - Check `aiostreams` logs for `401` (mismatch between `ACCESS_KEY` in Portainer and the custom Movy URL inside AIOStreams) or timeout (>10s).
   - If Movy upstream (`movy.sx`) is down, you can temporarily point AIOStreams' custom addon URL to `/<ACCESS_KEY>/raw/all/manifest.json` or `/<ACCESS_KEY>/raw/hexa/manifest.json` (or fix the scraper in `src/providers/movy.ts` and redeploy).

#### C. Streams appear in Stremio, but playback fails, spins forever, or returns `401` / `403` / `502`
1. Open **`https://proxy.my-easynews-plus.duckdns.org/status`** in a browser tab while starting playback in Stremio (`https://web.stremio.com` with DevTools Network tab open).
2. Inspect the exact failing media request URL:
   - **`HTTP 401` on `/proxy/...`:** `PROXY_PASSWORD` in Portainer does not match AIOStreams → Proxy → MediaFlow Credentials. Check `multibyte-proxy` startup logs for `API Password: Enabled`.
   - **No traffic hits `/status` at all:** Check whether AIOStreams Proxy is still enabled and using `https://proxy.my-easynews-plus.duckdns.org`, or check CORS / browser console errors in Stremio Web.
   - **Traffic hits `/status` but stalls / slow speed:**
     - Check **Per-Host Adaptive Concurrency** on `/status` — if `ams-dl-01.easynews.com` or debrid host shows backoff/rate-limiting, lower `PROXY_CONCURRENCY` (e.g. `5` → `3`) in Portainer.
     - Check **HLS Multi-Segment Prefetcher** hits/misses and `multibyte-proxy` container logs for upstream CDN `403`/`404`/timeout errors.
     - Note: Some MKV/AC3/EAC3/HEVC streams don't decode natively in Chrome (`web.stremio.com`) without Stremio Desktop/TV/ExoPlayer — verify whether the HTTP stream returned `200`/`206` in Network DevTools before assuming a server bug.

#### D. Easynews or Premiumize streams missing from AIOStreams
- Check **AIOStreams → Services** (`https://my-easynews-plus.duckdns.org/stremio/configure`) to verify Premiumize API key and Easynews username/password are enabled and valid.
- Check **`aiostreams` logs** in Portainer for upstream errors from `torrentio.strem.fun`, Comet, or Easynews Search (or `7000ms` timeouts).
- Cross-check the fallback **`Torrentio PM`** section in Stremio to tell whether Premiumize/Torrentio itself is down vs AIOStreams.

#### E. Stream ordering or clean formatting got reset
- Re-check **Section 3** above:
  - `Filters → Stream Expression → Ranked Stream Expressions` (`Movy=300`, `usenet=200`, `debrid=100`)
  - `Sorting → Global` (`Stream Expression Score` at `#1`)
  - `Formatter` (emoji-free custom Name & Description templates)
- Click **Save** under **Save & Install** and test on `tt0472954:16:1`.

---

## 5. Deploying Code Changes

1. Edit code locally in `c:\movy-stremio-addon` and verify build:
   - Movy addon: `npm run build` (TypeScript → `dist/`)
   - Multibyte proxy: `cd multibyte-proxy && npm test` (builds and runs integration tests)
2. Commit and push to `https://github.com/prevenminiclip-sketch/addons.git` (`main`).
3. In **Portainer** (`https://192.168.121.98:9443`) → **Stacks** → **`movy`**:
   - Click **Pull and redeploy** (enable **Re-pull image and redeploy**).
   - Verify the deployed commit hash updates and all 4 containers return to healthy/running.

---

## 6. Key Repository Files

- `docker-compose.yml` & `portainer-stack.yml` — Full 4-service Docker Compose stack (`docker-compose.yml` is deployed by Portainer GitOps)
- `entrypoint-caddy.sh` & `Dockerfile.caddy` — DuckDNS wildcard SSL & reverse proxy routing rules
- `.env.example` — Environment variable reference
- `src/server.ts` — Movy Stremio Addon HTTP server, manifests (`/raw/<provider>/manifest.json`), `/debug`, `/health`
- `src/metadata.ts` & `src/upstream.ts` — Cinemeta-first metadata resolution and direct/SOCKS5 HTTP client
- `src/providers/manager.ts` — Provider orchestration, diagnostics, and HLS stream playback prober
- `src/providers/movy.ts`, `hexa.ts`, `moviebox.ts`, `rivestream.ts` — Upstream stream scrapers
- `multibyte-proxy/src/server.ts` — MediaFlow-compatible proxy HTTP server (`/proxy/stream`, `/proxy/hls`, `/proxy/ip`, `/status`, `/metrics`, `/health`)
- `multibyte-proxy/src/byte-range-accelerator.ts` & `hls-accelerator.ts` — Multi-connection byte-range & HLS prefetch engines
