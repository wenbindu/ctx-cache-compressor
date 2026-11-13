# syntax=docker/dockerfile:1.7

FROM rust:1-slim-bookworm AS builder

WORKDIR /app

COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY adapters/openai.lua adapters/anthropic.lua ./adapters/

RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/app/target \
    cargo build --release --locked --bin ctx-cache-compressor \
    && cp /app/target/release/ctx-cache-compressor /tmp/ctx-cache-compressor

FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --no-create-home --uid 10001 --shell /usr/sbin/nologin ctx

WORKDIR /app

COPY --from=builder /tmp/ctx-cache-compressor /usr/local/bin/ctx-cache-compressor
COPY providers/compression.example.json /etc/ctx-cache/providers/compression.json
COPY adapters/openai.lua adapters/anthropic.lua /etc/ctx-cache/adapters/

ENV RUST_LOG=info
ENV CTX_CACHE_COMPRESSOR__SERVER__PERMISSIVE_CORS=false
ENV CTX_CACHE_COMPRESSOR__COMPRESSION__PROVIDER_FILE=/etc/ctx-cache/providers/compression.json
EXPOSE 8080

USER ctx

CMD ["ctx-cache-compressor"]
