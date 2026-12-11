# Always-on cloud browser reachable only on the owner's personal Tailscale network.
# Base: linuxserver/chromium (Chromium in a KasmVNC web UI on :3001, persistent profile in /config).
FROM lscr.io/linuxserver/chromium:latest

# Static Tailscale binaries (userspace networking, so no /dev/net/tun is needed on Railway).
COPY --from=docker.io/tailscale/tailscale:stable /usr/local/bin/tailscaled /usr/local/bin/tailscaled
COPY --from=docker.io/tailscale/tailscale:stable /usr/local/bin/tailscale /usr/local/bin/tailscale

COPY custom-services.d/tailscale /custom-services.d/tailscale
RUN chmod +x /custom-services.d/tailscale

ENV TITLE="ThumbGate cloud browser" \
    CHROME_CLI="--disable-dev-shm-usage --no-first-run"
