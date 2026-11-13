# Release and deployment

Production contains one Rust service, Lua adapter files, and a compression provider profile. Bun, chat profiles, chat credentials, and Playground UI are development-only.

## Native archive

```bash
scripts/package_release.sh
# Another installed target:
TARGET=x86_64-unknown-linux-gnu scripts/package_release.sh
```

The archive and SHA-256 checksum land in `dist/`. Contents include the executable, `providers/compression.example.json`, `adapters/*.lua`, public configs/docs, systemd files, and launcher/smoke scripts. No system Lua, Cargo, or Bun is needed on the target machine.

After extraction, edit the compression profile's model/endpoint and inject its credential:

```bash
COMPRESSION_API_KEY=... scripts/run_release.sh
```

The bundled production config resolves its provider path relative to `deploy/config/`, independently of the calling directory. If relocating the config, set the provider path explicitly.

## Container

```bash
docker build -t ctx-cache-compressor:local .
docker run --rm -p 127.0.0.1:8080:8080 \
  -e COMPRESSION_API_KEY ctx-cache-compressor:local
```

The image runs as UID 10001, contains vendored Lua in the Rust binary, and defaults to `/etc/ctx-cache/providers/compression.json`. It never exposes Rust chat/demo endpoints. Entrypoint arguments can run `ctx-cache-compressor --check-config`.

Compose mounts repository `providers/` and `adapters/` read-only under `/etc/ctx-cache/`; its provider path defaults to `/etc/ctx-cache/providers/compression.example.json`. To use an ignored local profile, set:

```bash
CTX_CACHE_COMPRESSOR_PROVIDER_FILE=/etc/ctx-cache/providers/compression.local.json \
COMPRESSION_API_KEY=... docker compose up --build
```

Select the path **inside the container**. A different credential_env name must also be injected into that container, or mount a credential_file with permissions readable by UID 10001. Do not bake secrets into Docker layers. Read-only directory mounts allow host-side file replacement for hot reload; changing core env/config still requires a restart.

## systemd

Install these paths or adjust the unit/environment accordingly:

- Binary: `/opt/ctx-cache-compressor/bin/ctx-cache-compressor`.
- Core config: `/etc/ctx-cache-compressor/prod.toml`.
- Compression profile: `/etc/ctx-cache-compressor/providers/compression.json`.
- Lua scripts: `/etc/ctx-cache-compressor/adapters/`.
- Environment: `/etc/ctx-cache-compressor/ctx-cache-compressor.env`.
- Unit: `/etc/systemd/system/ctx-cache-compressor.service`.

The example environment sets an absolute provider path, overriding the archive-relative path in prod.toml. Copy the example compression profile and both adapters; the relative script path then resolves correctly. Restrict environment/secret-file permissions and create the `ctx-cache-compressor` service user before enabling the unit.

## Operations and migration

`--config PATH --check-config` checks parsing and adapter construction without a network call; `--version` reports the binary version. A valid profile/script update is picked up on the next model invocation. Invalid reloads retain the last valid version and log a warning. Refer to [Lua ABI](./lua-adapters.md) for atomic rollout and credential rotation.

Old `[llm]` configuration remains compression-only fallback if provider_file is absent. It is never the chat configuration. Old `server.enable_demo_routes` no longer enables any routes: Rust `/demo/*` was removed. Upgrade callers and Playground together.

Core API is unauthenticated and process-local. Put it behind a trusted network/authentication boundary; CORS is disabled by default but is not authentication. Set realistic max_sessions, max_session_bytes, and compression concurrency/queue limits. There is no aggregate maxmemory/eviction or persistence. SIGINT/SIGTERM gracefully closes the HTTP server; queued/background work is not a durable queue and may be interrupted on exit.

## Release validation

```bash
./service.sh check
docker compose config --quiet
scripts/package_release.sh
docker build -t ctx-cache-compressor:release-check .
```

Validate `/health` in the native/container deployments and check model connectivity with an explicitly authorized test request. Mock tests and config checks do not verify real credentials or summary quality.

Before tagging: inspect tracked files for secrets, ensure local profiles and build artifacts remain ignored, confirm LICENSE is present, and ensure the tag matches Cargo's version. The release workflow gates packaging on Rust fmt/clippy/tests and Bun typecheck/tests/build, then publishes native archives and Linux AMD64/ARM64 images. Do not publish from a dirty, unreviewed worktree.
