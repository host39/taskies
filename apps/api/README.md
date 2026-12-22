# Taskies: API

The axum HTTP server that signs people in and syncs their records. Clients pull all of an account's data and work on it locally, so the API never pages, searches, or filters for them ([#64](https://github.com/host39/taskies/issues/64)).

| Part | Where |
| --- | --- |
| Composition root | `src/helpers/bootstrap.rs`: builds the services and the app state |
| Routes | `src/routes/`: OpenAPI routes ([docs/openapi.md](../../docs/openapi.md)) |
| Binaries | `src/bin/server.rs` (default) and `src/bin/lambda.rs` (feature `lambda`, [docs/deployment-lambda.md](../../docs/deployment-lambda.md)) |
| Container | `Dockerfile` ([docs/deployment-container.md](../../docs/deployment-container.md)) |
| Tests | `tests/`, Bruno API tests in `tests/bruno` (`bash scripts/test-bruno.sh`) |

Run it with `make dev-api` (port 3000, settings in `.env.local`, [docs/env.md](../../docs/env.md)).
