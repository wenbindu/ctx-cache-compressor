# syntax=docker/dockerfile:1.7
FROM golang:1.24-bookworm AS builder
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o /ctx-cache-compressor ./cmd/ctx-cache-compressor

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --no-create-home --uid 10001 --shell /usr/sbin/nologin ctx
WORKDIR /app
COPY --from=builder /ctx-cache-compressor /usr/local/bin/ctx-cache-compressor
COPY providers/compression.example.json /etc/ctx-cache/providers/compression.json
ENV CTX_CACHE_COMPRESSOR__SERVER__HOST=0.0.0.0
ENV CTX_CACHE_COMPRESSOR__SERVER__PORT=8013
ENV CTX_CACHE_COMPRESSOR__COMPRESSION__PROVIDER_FILE=/etc/ctx-cache/providers/compression.json
EXPOSE 8013
USER ctx
CMD ["ctx-cache-compressor"]
