FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

# Install ThumbGate CLI globally inside the sandbox microVM image
RUN npm install -g thumbgate@latest

ENV THUMBGATE_FAIL_MODE=closed \
    THUMBGATE_THUMBS_DOWN_BLOCKS=1 \
    THUMBGATE_NO_TELEMETRY=1

COPY entrypoint.sh /usr/local/bin/thumbgate-sandbox-entrypoint
RUN chmod +x /usr/local/bin/thumbgate-sandbox-entrypoint

ENTRYPOINT ["/usr/local/bin/thumbgate-sandbox-entrypoint"]
