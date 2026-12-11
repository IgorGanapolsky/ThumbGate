FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl unzip ca-certificates util-linux \
    && rm -rf /var/lib/apt/lists/*
# Install kiro-cli once at build time; login state lives on the volume (HOME=/data) at runtime.
RUN HOME=/opt/kiro-home curl -fsSL https://cli.kiro.dev/install | HOME=/opt/kiro-home bash -s -- --no-modify-path \
    && cp /opt/kiro-home/.local/bin/kiro-cli* /usr/local/bin/ && rm -rf /opt/kiro-home
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY bridge.mjs login.sh ./
ENV HOME=/data
CMD ["node", "bridge.mjs"]
