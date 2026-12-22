# syntax=docker/dockerfile:1
#
# API image with the `server` and `migrate` binaries, and `taskies-mcp` (the MCP server's HTTP
# transport, run as its own container). Build from the repository root:
#   docker build -f apps/api/Dockerfile -t taskies-api .
# See docs/deployment-container.md.

FROM rust:1-slim-bookworm@sha256:47145dcd375f5f2a29b245a79009b5a341c6001cf42e9bff5f5e5ab9f4abf16a AS build
WORKDIR /app

COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/app/target \
    cargo build --release --locked --no-default-features --features taskies-api/methods \
      -p taskies-api -p taskies-database -p taskies-mcp \
    && mkdir -p /out \
    && cp target/release/server target/release/migrate target/release/taskies-mcp /out/

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home app

COPY --from=build /out/ /usr/local/bin/

USER app
ENV HOST=0.0.0.0 \
    PORT=3000
EXPOSE 3000

# Run `migrate` as a one-off task before rolling out a new version.
CMD ["server"]
