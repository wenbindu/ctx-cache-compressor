# Build, operate and release

Requires Go 1.24+; Bun 1.4+ is needed only for Playground development. The repository's local `service.sh` uses Python 3 to launch services in separate OS sessions; the production Go binary and release runner do not require Python.

```bash
./service.sh check
./service.sh bench
scripts/package_release.sh
# Optional cross build:
GOOS=linux GOARCH=arm64 scripts/package_release.sh
```

Packages under `dist/` contain the Go binary, non-secret compression profile/config, license, operational docs and systemd/release scripts. No Playground, chat credentials, Lua adapters or local configuration are packaged. SHA-256 files accompany archives. CI runs Go format/vet/race checks and Playground checks before packaging. Tag publishing is an operator action.

Extract a package and run `COMPRESSION_API_KEY=... scripts/run_release.sh`. The production config binds `0.0.0.0:8013`; use a trusted private network or authenticated reverse proxy. Use `docker compose --env-file .env.local up --build` to pass the compression key, URL, model and generation settings from the local file. Docker Compose publishes only `127.0.0.1:8013` and mounts compression profiles read-only. The image contains one Go binary and system CA certificates, without frontend assets.

Local operation uses `./service.sh start|stop|restart|status`. The Go address is fixed to `127.0.0.1:8013`; Playground defaults to 3000. PID/log paths are separately defined under `.run/`. Mutations are locked, stale PIDs are checked against the full executable path, and port conflicts are reported without signaling unrelated processes. `start force` and `restart` stop only registered matching processes. A process started manually without a PID file must be reconciled by its operator. Use `./service.sh logs core -f` or `logs playground -f` for detailed logs. Build after edits before restarting.

Both services are independent. Sessions are process-local and disappear on restart. Stop the previous Rust process explicitly before migration; the new manager does not guess ownership of legacy PID files. Local ignored config and environment files remain unchanged by install. Use the new example configuration, especially when removing custom compression scripts/templates.

Before publishing, verify no secrets or ignored local artifacts are tracked, current UI screenshots match the build, production packages contain only required assets, and `LICENSE` is present. Benchmark results must distinguish synthetic providers from real-model performance.
