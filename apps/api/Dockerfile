# syntax=docker/dockerfile:1.21@sha256:27f9262d43452075f3c410287a2c43f5ef1bf7ec2bb06e8c9eeb1b8d453087bc
# Build from the repository root. See docs/deployment-container.md.

# The pinned Rust image brings the C compiler, linker, and CA bundle, so nothing is installed here.
FROM rust:1.100.1-alpine@sha256:1906bb6dd3d6de828a5b0707f06fb35c1f1de4e79c3bceb0193df54e7caa6d32 AS build
SHELL ["/bin/ash", "-eo", "pipefail", "-c"]
WORKDIR /app

COPY .cargo/config.toml .cargo/config.toml
COPY Cargo.toml Cargo.lock ./
COPY apps/api/ apps/api/
COPY apps/copilot/ apps/copilot/
COPY apps/mcp/ apps/mcp/
COPY packages/ packages/
# `taskies-mcp` ships in the same image and runs as its own container (docs/deployment-container.md).
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/app/target \
    target="$(rustc -vV | sed -n 's/^host: //p')" \
    && RUSTFLAGS="-C target-feature=+crt-static" cargo build --release --locked \
        --target "$target" -p taskies-api -p taskies-mcp --no-default-features \
        --features taskies-api/methods --bin server --bin taskies-mcp \
    && mkdir -p /out/data/attachments /out/data/backups \
    && cp "target/$target/release/server" "target/$target/release/taskies-mcp" /out/ \
    && readelf -l -d /out/server /out/taskies-mcp > /out.elf \
    && ! grep -Eq 'INTERP|NEEDED' /out.elf

FROM scratch
# Use the same production bundle as the web release archive. Copy only its runtime files.
# Keep /web searchable when COPY creates it, and keep the bundle files read-only.
COPY --chmod=u=rX,go=rX apps/web/dist/index.html* apps/web/dist/manifest.webmanifest* apps/web/dist/service-worker.js* apps/web/dist/favicon.svg* /web/
COPY --chmod=u=rX,go=rX apps/web/dist/icons/ /web/icons/
COPY --chmod=u=rX,go=rX apps/web/dist/static/ /web/static/
COPY --from=build --chmod=0555 /out/server /server
COPY --from=build --chmod=0555 /out/taskies-mcp /taskies-mcp
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
# The default `ATTACHMENTS_DIR` and `BACKUP_DIR`: a named volume on `/data` starts writable.
COPY --from=build --chown=10001:10001 --chmod=0700 /out/data /data

USER 10001:10001
ENV HOST=0.0.0.0 PORT=3000 TASKIES_WEB_DIR=/web
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 CMD ["/server", "health"]
ENTRYPOINT ["/server"]
