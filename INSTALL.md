# Complete Installation Guide — Self-Hosted Stremio Stack

Complete step-by-step guide to deploy and configure the **AIOStreams + Multibyte Proxy + Movy + Caddy Wildcard SSL** stack from scratch on any Linux Docker / Portainer host.

> **Security Note:** This guide contains **zero secrets, API keys, or personal credentials**. Store your generated keys and service credentials safely in your own password manager.

---

## Architecture & Containers

All 4 containers deploy together in a single Portainer stack using `network_mode: "host"`:

| Container | Local Port | Public HTTPS URL | Role |
| --- | --- | --- | --- |
| `movy-caddy-ssl` | `:443` (`http_port 7080`) | `https://<DOMAIN>` & `*.<DOMAIN>` | Automatic DuckDNS DNS-01 wildcard TLS + reverse proxy |
| `aiostreams` | `:3080` | `https://<DOMAIN>` | Official upstream AIOStreams (`ghcr.io/viren070/aiostreams:latest`) |
| `multibyte-proxy` | `:8888` | `https://proxy.<DOMAIN>` | MediaFlow-compatible 5x byte-range & HLS/DASH accelerator |
| `movy-stremio-addon` | `:7000` | `https://movy.<DOMAIN>` | Direct HLS/DASH/HTTP scraper (Movy, Hexa, MovieBox, Rivestream) + `/debug` prober |

> **Host Port Safety:** Ports **`80`** and **`3000`** are never touched (safe alongside Grafana, Solar Assistant, Home Assistant, Pi-hole, etc.).

---

## Prerequisites

1. **Linux host** with Docker + Portainer installed (x86_64 or ARM64/Raspberry Pi, ideally **2 GB+ RAM** for the initial Caddy/Node image build).
2. **Free host ports:** `443`, `7080`, `3080`, `7000`, `8888`.
3. **DuckDNS domain:** Create a free subdomain at [duckdns.org](https://www.duckdns.org) (e.g., `your-subdomain.duckdns.org`), point it to your public WAN IP, and copy your **DuckDNS Token**.
   - *Dynamic IP tip:* `movy-caddy-ssl` uses `DUCKDNS_TOKEN` for TLS DNS-01 challenges, not dynamic A-record IP updates. If your ISP changes your WAN IP, also run DuckDNS updates via your router, a cron job, or a lightweight DuckDNS updater container.
4. **Router port forwarding:** Forward **TCP `443` → `<server-LAN-IP>:443`**. *(Port 80 does NOT need to be forwarded.)*
5. **Service accounts** *(use whichever combination you have)*: Easynews, Premiumize, and/or TorBox.

---

## Step 1 — Generate Your Secrets

Generate these values once and save them in a password manager:

1. **`AIOSTREAMS_SECRET_KEY`** *(64-char hex — never change after initial setup)*:
   - **Linux/macOS:**
     ```bash
     openssl rand -hex 32
     ```
   - **Windows PowerShell:**
     ```powershell
     -join ((0..31) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })
     ```
2. **`PROXY_PASSWORD`** — Any strong alphanumeric secret (e.g., `openssl rand -hex 16`).
3. **`ACCESS_KEY`** *(optional, recommended)* — URL-safe token protecting your Movy endpoints (e.g., `openssl rand -hex 12`).

---

## Step 2 — Deploy the Stack in Portainer

### Option A — Portainer GitOps *(Recommended — enables 1-click updates)*
1. Open **Portainer** → **Stacks** → **+ Add stack**.
2. Name: `movy` (or any stack name).
3. Build method: **Repository**.
   - **Repository URL:** `https://github.com/prevenminiclip-sketch/addons.git`
   - **Repository reference:** `refs/heads/main`
   - **Compose path:** `docker-compose.yml`

*(Option B — Web Editor: paste the contents of `portainer-stack.yml` directly into Portainer's Web Editor instead.)*

### Add Environment Variables
Under **Environment variables**, add:

| Variable | Required? | Example / Value |
| --- | --- | --- |
| `DOMAIN` | **Required** | `your-subdomain.duckdns.org` |
| `DUCKDNS_TOKEN` | **Required** | Your token from `duckdns.org` |
| `AIOSTREAMS_SECRET_KEY` | **Required** | 64-char hex string from Step 1 |
| `PROXY_PASSWORD` | **Required** | Strong secret from Step 1 |
| `ACCESS_KEY` | Recommended | URL-safe key from Step 1 (leave blank for open routes) |
| `AIOSTREAMS_AUTH` | Optional | `admin:yourpassword` (locks the AIOStreams operator UI) |

*(Balanced Multibyte Proxy defaults — 5x concurrency, 4 MB chunks, 128 MB RAM cap, 4-segment HLS prefetch — are built in automatically and only need overrides if you want to tune them.)*

### Deploy
Click **Deploy the stack**.
- The **first deploy** takes ~1–5 minutes while `xcaddy` compiles Caddy with the DuckDNS plugin and Node builds the two TypeScript services. Subsequent redeploys are much faster thanks to Docker layer caching.

---

## Step 3 — Verify Containers & Wildcard HTTPS

1. In Portainer → `movy` stack, verify all 4 containers are **running / healthy**:
   - `aiostreams`
   - `multibyte-proxy`
   - `movy-stremio-addon`
   - `movy-caddy-ssl`
2. Open these 3 URLs in your browser (replace `<DOMAIN>` and `<ACCESS_KEY>`):
   - **AIOStreams API:** `https://<DOMAIN>/api/v1/status` → expects `HTTP 200` JSON
   - **Multibyte Proxy Dashboard:** `https://proxy.<DOMAIN>/status` → live status UI
   - **Movy Health & Diagnostics:** `https://movy.<DOMAIN>/health` → expects `HTTP 200`, and `https://movy.<DOMAIN>/<ACCESS_KEY>/debug` *(or `/debug` if `ACCESS_KEY` is unset)* → test `tt0472954:16:1` (`series`) and click **Probe Stream Playback** to confirm `READY_TO_PLAY`.

> If HTTPS fails, inspect `movy-caddy-ssl` logs in Portainer and check `DOMAIN`, `DUCKDNS_TOKEN`, DuckDNS WAN IP, and router port-forward TCP `443`.

---

## Step 4 — Configure AIOStreams

Open **`https://<DOMAIN>/stremio/configure`** in your browser.

1. Switch the Interface Mode to **`ADVANCED`** (required to view Ranked Stream Expressions and Global Sorting).

### A. Services
Go to **Services** and enable whichever providers you use:
- **Easynews:** Enable + enter username & password.
- **Premiumize:** Enable + enter Premiumize API key.
- **TorBox** *(optional)*: Enable + enter TorBox API key.

### B. Addons
Go to **Addons** and add/enable:
1. **Movy (Custom Addon):**
   - Click **Add Custom Addon** and enter:
     ```text
     http://127.0.0.1:7000/<ACCESS_KEY>/raw/movy/manifest.json
     ```
     *(If `ACCESS_KEY` is blank, use `http://127.0.0.1:7000/raw/movy/manifest.json`. To include Hexa 4K, MovieBox, and Rivestream as well, use `/raw/manifest.json` instead of `/raw/movy/manifest.json`.)*
   - Set **Timeout:** `10000` ms.
   - *Expected UI quirk:* Your browser's DevTools may log `ERR_CONNECTION_REFUSED` for `127.0.0.1:7000` while editing in the browser because your browser is not running on the Docker host. Server-side fetches from `aiostreams` succeed over `network_mode: host`.
2. **Easynews Search** *(Built-in)* — API v3.0, timeout `7000` ms.
3. **Torrentio** *(Built-in)* — automatically uses your enabled Debrid services (Premiumize and/or TorBox), timeout `7000` ms.
4. **Comet** *(Built-in)* — Debrid backup, set **Include P2P: Off**, **Remove Trash: On**, timeout `7000` ms.
5. *(Optional)* **TorBox Search** *(Built-in)* — if using TorBox / TorBox Pro Usenet.

### C. Proxy (Multibyte Proxy)
Go to **Proxy** and set:
- **Enable Proxy:** `On`
- **Proxy Service:** `MediaFlow Proxy`
- **URL:** `https://proxy.<DOMAIN>`
- **Public URL:** `https://proxy.<DOMAIN>`
- **Credentials / API Password:** Exact value of your `PROXY_PASSWORD` env var
- **Proxied Services / Addons:** Leave unrestricted so Movy, Easynews, and Debrid all run through `multibyte-proxy` *(or exclude TorBox if you prefer direct TorBox playback)*.

> **CRITICAL:** Never set AIOStreams' Proxy **URL** to `http://127.0.0.1:8888`. AIOStreams enforces a private-IP SSRF check during `/proxy/ip` and fails with `HTTP 400`. Always use `https://proxy.<DOMAIN>` for both **URL** and **Public URL**.

### D. Stream Ordering (`Movy → Easynews → Debrid`)
1. Go to **Filters → Stream Expression → Ranked Stream Expressions** and add:
   - `addon(streams, 'Movy')` → Score **`300`**
   - `type(streams, 'usenet')` → Score **`200`**
   - `type(streams, 'debrid')` → Score **`100`**
   *(Optional: to rank TorBox ahead of Premiumize, replace the 3rd line with `service(streams, 'torbox')` = `150` and `service(streams, 'premiumize')` = `100`.)*
2. Go to **Sorting → Global** and place the top criteria in this exact order:
   1. **`Stream Expression Score`** (`desc`)
   2. **`Cached`** (`desc`)
   3. **`Library`** (`desc`)
   4. **`Resolution`** (`desc`)
   5. **`Quality`** (`desc`)
3. Leave **`Preferred Stream Types`** **empty**.
   *(Why: Movy emits both HLS `.m3u8` streams [`live`] and direct HTTP streams [`http`]. Sorting by Stream Type splits Movy across the top and bottom of the stream list; Ranked Stream Expressions keeps all Movy links unified at #1.)*

### E. Clean Emoji-Free Card Formatter
Go to **Formatter** → select **Custom** and paste:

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

### F. Save & Install
1. Go to **Save & Install**, set a config password, and click **Create / Save**.
2. **Save your generated UUID and config password** in your password manager (future edits update your UUID in place with no Stremio reinstall needed).
3. Click **Install in Stremio** (or copy the generated `manifest.json` URL into Stremio → **Addons → + Add addon**).

---

## Step 5 — Stremio Addon Order & End-to-End Verification

1. **Put AIOStreams First in Stremio:**
   - Open **Stremio → Addons → Installed**.
   - If you also keep a standalone fallback addon (e.g., standalone `Torrentio PM` in case your home server is ever offline), ensure **AIOStreams** sits **above** it so Stremio's default `All` view and auto-play pick AIOStreams #1 (`Movy`) first.
   - *(To move an older addon below AIOStreams: copy & verify its `manifest.json` URL returns valid JSON, uninstall it, and re-add it via `+ Add addon` so it appends to the bottom.)*
2. **Test Playback:**
   - Open any movie/episode in Stremio (e.g., *It's Always Sunny in Philadelphia* S16E01).
   - Confirm **`AIOSTREAMS`** is the first section, ordered **Movy → Easynews → TorBox/Premiumize**, with clean emoji-free cards.
   - Start playback and open `https://proxy.<DOMAIN>/status` to confirm live active streams, MB/s speed, and HLS prefetch or 5x byte-range cache hits.
3. **Browser (`web.stremio.com`) Note:** If `https://<DOMAIN>` opens fast in a direct browser tab, yet `https://web.stremio.com` holds addon requests `[pending]` in Chrome/Edge, allow **Local Network Access** in Chrome/Edge site permissions for `web.stremio.com`.

---

## Step 6 — Updating & 5-Minute Disaster Recovery

### Updating Anytime
- `aiostreams` tracks the **official upstream image** (`ghcr.io/viren070/aiostreams:latest`), not a fork.
- To update AIOStreams, Movy, Multibyte Proxy, or Caddy: open **Portainer** → `movy` stack → **Pull and redeploy** (enable **Re-pull image and redeploy**). All AIOStreams settings remain preserved in the `aiostreams_data` volume.

### Backing Up for a Fast Rebuild on a New Machine
Keep these **two items** backed up safely:
1. Your **5 Portainer environment variables** (`DOMAIN`, `DUCKDNS_TOKEN`, `AIOSTREAMS_SECRET_KEY`, `PROXY_PASSWORD`, `ACCESS_KEY`).
2. Your **AIOStreams config**:
   - **Easiest:** In AIOStreams → **Save & Install → Export Config** (JSON). On a new host, deploy the stack in Portainer, click **Import Config**, update the proxy URL if your domain changed, click **Save**, and install in Stremio.
   - **Zero-Stremio-reinstall migration:** Back up the `aiostreams_data` volume (`db.sqlite`) and reuse the exact same `AIOSTREAMS_SECRET_KEY` on the new host — existing Stremio installs keep working automatically.

---

## Step 7 — Home Assistant Integration (Optional, HACS)

This repository is also a ready-to-install **HACS Custom Repository** (`custom_components/stremio_stack`, zero external pip dependencies).

### Install via HACS
1. Open **Home Assistant → HACS → ⋮ → Custom repositories**.
2. Add `https://github.com/prevenminiclip-sketch/addons` with Category **Integration**.
3. Search for **Stremio Stack**, click **Download**, and restart Home Assistant.
4. Go to **Settings → Devices & Services → + Add Integration → Stremio Stack**.
5. Fill in:
   - **Multibyte Proxy URL (required):** `http://<server-LAN-IP>:8888` *(or `https://proxy.<DOMAIN>`)*
   - **AIOStreams URL (optional):** `http://<server-LAN-IP>:3080` *(enables `AIOStreams online` sensor)*
   - **Movy Addon URL (optional):** `http://<server-LAN-IP>:7000` *(enables `Movy Addon online` sensor)*
   - **Polling interval:** `10` seconds (`5`–`300`)
   - **Verify SSL certificates:** On *(disable only for self-signed LAN certificates)*

*(Manual install: copy `custom_components/stremio_stack` into `<ha-config>/custom_components/stremio_stack` and restart Home Assistant.)*

**What you get under one Stremio Stack device:**
- **Sensors:** Active streams, Now playing, Live throughput (`Mbit/s`), Total data accelerated (`GB`), RAM buffer used (`MB`), Cache hit ratio (`%`), Total streams served, Proxy uptime (`s`), Host backoffs
- **Binary Sensors:** Streaming (`running`), Multibyte Proxy online, AIOStreams online, Movy Addon online, Upstream rate limited (`problem`)
- **Button:** Refresh metrics *(plus redacted Diagnostics export and Options/Reconfigure GUI flows)*

---

## Troubleshooting Quick Reference
For detailed layer-by-layer diagnostics (Caddy TLS, Movy `/debug` prober, Multibyte Proxy `/status`, Easynews/Debrid errors, and known gotchas), see [`AGENTS.md`](AGENTS.md).
