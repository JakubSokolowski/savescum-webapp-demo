FROM debian:bookworm-slim

ARG BUN_VERSION=1.3.13

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl unzip \
    && curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64-baseline.zip" -o /tmp/bun.zip \
    && unzip -oq /tmp/bun.zip -d /tmp/bun \
    && install -m 0755 /tmp/bun/bun-linux-x64-baseline/bun /bin/bun \
    && rm -rf /tmp/bun /tmp/bun.zip /var/lib/apt/lists/*

WORKDIR /app/driver
COPY vendor/savescum-sdk-0.1.0.tgz /app/vendor/savescum-sdk-0.1.0.tgz
COPY driver/package.json driver/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY driver/driver.ts ./driver.ts

ENTRYPOINT ["/bin/bun", "run", "/app/driver/driver.ts"]
