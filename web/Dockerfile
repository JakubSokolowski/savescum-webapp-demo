FROM debian:bookworm-slim

ARG BUN_VERSION=1.4.5

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl unzip \
    && curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64-baseline.zip" -o /tmp/bun.zip \
    && unzip -oq /tmp/bun.zip -d /tmp/bun \
    && install -m 0755 /tmp/bun/bun-linux-x64-baseline/bun /bin/bun \
    && rm -rf /tmp/bun /tmp/bun.zip /var/lib/apt/lists/*

WORKDIR /app/web
COPY vendor/jakubsokolowski-savescum-0.1.0.tgz /tmp/savescum-sdk.tgz
RUN mkdir -p /app/web/node_modules/@jakubsokolowski/savescum \
    && tar -xzf /tmp/savescum-sdk.tgz --strip-components=1 -C /app/web/node_modules/@jakubsokolowski/savescum \
    && rm -f /tmp/savescum-sdk.tgz
COPY web/package.json ./
COPY web/server.ts ./server.ts

EXPOSE 3000
ENTRYPOINT ["/bin/bun", "run", "/app/web/server.ts"]
