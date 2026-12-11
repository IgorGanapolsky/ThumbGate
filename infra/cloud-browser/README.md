# Cloud browser (tailnet only)

A Chromium with a persistent profile, so one-time sign-ins (and any human checks) are done by the
owner from a phone and then survive restarts. It is NOT exposed on the public internet: Railway
generates no public domain, and the UI is served only over the owner's personal Tailscale network
via `tailscale serve`.

- Railway service root: `infra/cloud-browser`, volume mounted at `/config`.
- Required variable: `TS_AUTHKEY` (Tailscale auth key, set in the Railway dashboard; never commit it).
- Optional: `TS_HOSTNAME` (default `cloud-browser`).
- Open `https://cloud-browser.<tailnet>.ts.net/` from a device signed in to the same tailnet.
- Agents cannot join the tailnet, so this is for the owner's hands, not for agent automation.
