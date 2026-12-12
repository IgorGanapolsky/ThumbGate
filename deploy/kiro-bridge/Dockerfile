FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl unzip ca-certificates util-linux git jq \
    && rm -rf /var/lib/apt/lists/*
# Install kiro-cli system-wide at build time; login state lives on the volume (HOME=/data) at runtime.
RUN curl -fsSL https://cli.kiro.dev/install | Q_INSTALL_GLOBAL=1 bash -s -- --no-modify-path && which kiro-cli
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY bridge.mjs login.sh agent-prompt.md kiro-agent.json ./
ENV HOME=/data
CMD ["node", "bridge.mjs"]
