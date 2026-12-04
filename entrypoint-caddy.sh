#!/bin/sh
set -e

# Target domain priority: DOMAIN -> DUCKDNS_DOMAIN -> :7080
TARGET_DOMAIN="${DOMAIN:-${DUCKDNS_DOMAIN:-:7080}}"
AIOSTREAMS_PORT="${AIOSTREAMS_PORT:-3080}"
MOVY_PORT="${MOVY_PORT:-7000}"
PROXY_PORT="${PROXY_PORT:-8888}"

if [ -n "$DUCKDNS_TOKEN" ] && [ "$TARGET_DOMAIN" != ":7080" ]; then
    echo "[Caddy] Configuring DuckDNS DNS-01 wildcard SSL for ${TARGET_DOMAIN} and *.${TARGET_DOMAIN}"
    echo "[Caddy] Routing: https://${TARGET_DOMAIN} (AIOStreams:${AIOSTREAMS_PORT}) | https://movy.${TARGET_DOMAIN} (Movy:${MOVY_PORT}) | https://proxy.${TARGET_DOMAIN} (MultibyteProxy:${PROXY_PORT})"
    cat <<EOF > /etc/caddy/Caddyfile
{
    http_port 7080
}

${TARGET_DOMAIN}, *.${TARGET_DOMAIN} {
    tls {
        dns duckdns ${DUCKDNS_TOKEN}
    }

    @movy host movy.${TARGET_DOMAIN}
    handle @movy {
        reverse_proxy 127.0.0.1:${MOVY_PORT} {
            flush_interval -1
        }
    }

    @proxy host proxy.${TARGET_DOMAIN}
    handle @proxy {
        reverse_proxy 127.0.0.1:${PROXY_PORT} {
            flush_interval -1
        }
    }

    @aio host aio.${TARGET_DOMAIN}
    handle @aio {
        reverse_proxy 127.0.0.1:${AIOSTREAMS_PORT}
    }

    # Apex domain path routing (keeps direct Movy & Multibyte Proxy paths working alongside AIOStreams)
    handle /movy/* {
        reverse_proxy 127.0.0.1:${MOVY_PORT} {
            flush_interval -1
        }
    }
    handle /hexa/* {
        reverse_proxy 127.0.0.1:${MOVY_PORT} {
            flush_interval -1
        }
    }
    handle /moviebox/* {
        reverse_proxy 127.0.0.1:${MOVY_PORT} {
            flush_interval -1
        }
    }
    handle /rivestream/* {
        reverse_proxy 127.0.0.1:${MOVY_PORT} {
            flush_interval -1
        }
    }
    handle /raw/* {
        reverse_proxy 127.0.0.1:${MOVY_PORT} {
            flush_interval -1
        }
    }
    handle /debug* {
        reverse_proxy 127.0.0.1:${MOVY_PORT}
    }

    handle /proxy/stream* {
        reverse_proxy 127.0.0.1:${PROXY_PORT} {
            flush_interval -1
        }
    }
    handle /proxy/hls* {
        reverse_proxy 127.0.0.1:${PROXY_PORT} {
            flush_interval -1
        }
    }
    handle /proxy/dash* {
        reverse_proxy 127.0.0.1:${PROXY_PORT} {
            flush_interval -1
        }
    }
    handle /proxy/mpd* {
        reverse_proxy 127.0.0.1:${PROXY_PORT} {
            flush_interval -1
        }
    }
    handle /proxy/ip* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }
    handle /proxy/status* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }
    handle /proxy/metrics* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }
    handle /generate_urls* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }
    handle /generate_url* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }
    handle /generate_encrypted_or_encoded_url* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }

    # Default apex route -> AIOStreams UI & Stremio endpoints
    handle {
        reverse_proxy 127.0.0.1:${AIOSTREAMS_PORT}
    }
}
EOF
elif [ "$TARGET_DOMAIN" != ":7080" ]; then
    echo "[Caddy] Configuring automatic Let's Encrypt HTTPS for single domain: ${TARGET_DOMAIN}"
    cat <<EOF > /etc/caddy/Caddyfile
${TARGET_DOMAIN} {
    handle /movy/* {
        reverse_proxy 127.0.0.1:${MOVY_PORT} {
            flush_interval -1
        }
    }
    handle /hexa/* {
        reverse_proxy 127.0.0.1:${MOVY_PORT} {
            flush_interval -1
        }
    }
    handle /moviebox/* {
        reverse_proxy 127.0.0.1:${MOVY_PORT} {
            flush_interval -1
        }
    }
    handle /rivestream/* {
        reverse_proxy 127.0.0.1:${MOVY_PORT} {
            flush_interval -1
        }
    }
    handle /raw/* {
        reverse_proxy 127.0.0.1:${MOVY_PORT} {
            flush_interval -1
        }
    }
    handle /debug* {
        reverse_proxy 127.0.0.1:${MOVY_PORT}
    }
    handle /proxy/stream* {
        reverse_proxy 127.0.0.1:${PROXY_PORT} {
            flush_interval -1
        }
    }
    handle /proxy/hls* {
        reverse_proxy 127.0.0.1:${PROXY_PORT} {
            flush_interval -1
        }
    }
    handle /proxy/dash* {
        reverse_proxy 127.0.0.1:${PROXY_PORT} {
            flush_interval -1
        }
    }
    handle /proxy/mpd* {
        reverse_proxy 127.0.0.1:${PROXY_PORT} {
            flush_interval -1
        }
    }
    handle /proxy/ip* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }
    handle /proxy/status* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }
    handle /proxy/metrics* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }
    handle /generate_urls* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }
    handle /generate_url* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }
    handle /generate_encrypted_or_encoded_url* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }
    handle {
        reverse_proxy 127.0.0.1:${AIOSTREAMS_PORT}
    }
}
EOF
else
    echo "[Caddy] No domain provided, running on plain HTTP :7080"
    cat <<EOF > /etc/caddy/Caddyfile
:7080 {
    handle /movy/* {
        reverse_proxy 127.0.0.1:${MOVY_PORT}
    }
    handle /raw/* {
        reverse_proxy 127.0.0.1:${MOVY_PORT}
    }
    handle /debug* {
        reverse_proxy 127.0.0.1:${MOVY_PORT}
    }
    handle /proxy/* {
        reverse_proxy 127.0.0.1:${PROXY_PORT} {
            flush_interval -1
        }
    }
    handle /generate_url* {
        reverse_proxy 127.0.0.1:${PROXY_PORT}
    }
    handle {
        reverse_proxy 127.0.0.1:${AIOSTREAMS_PORT}
    }
}
EOF
fi

exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
