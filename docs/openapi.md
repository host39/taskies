# OpenAPI Documentation

The API uses [`utoipa`](https://docs.rs/utoipa) and [`utoipa-axum`](https://docs.rs/utoipa-axum) to generate an OpenAPI 3.1 document from route annotations and contract types.

## Viewing the Spec

With the API running locally (`ENVIRONMENT=local`):

- **OpenAPI JSON**: <http://localhost:3000/doc>
- **Swagger UI**: <http://localhost:3000/ui>

Both routes exist only in `local`, where they need no token. In every other environment they answer `404`, so a deployed API does not publish its route list. They belong to the `docs` feature of `taskies-api`, on by default; the [container image](./deployment-container.md) and the release builds use `--no-default-features --features methods`, so they carry neither the routes nor the Swagger UI assets.

Swagger UI is compiled into the server by [`utoipa-swagger-ui`](https://docs.rs/utoipa-swagger-ui) with its `vendored` feature: the build downloads nothing, and the page loads every asset from the API under its own content security policy (`SWAGGER_UI_POLICY`), with no request to another host.

## Adding a Documented Route

1. Define request and response DTOs in `packages/contracts` with `ToSchema` (see [ADR-004](./adr/004-contracts-and-type-sharing.md)).
2. Annotate the handler and register it with `routes!`:

   ```rust
   use axum::Json;
   use axum::extract::{Path, State};
   use taskies_contracts::{DetailsResponse, WidgetDto};
   use taskies_middleware::HttpError;
   use utoipa_axum::router::OpenApiRouter;
   use utoipa_axum::routes;

   use crate::config::AppState;

   pub fn router() -> OpenApiRouter<AppState> {
       OpenApiRouter::new().routes(routes!(get))
   }

   #[utoipa::path(
       get,
       path = "/api/v1/widgets/{widgetId}",
       tag = "widgets",
       params(("widgetId" = String, Path, description = "Widget id")),
       responses(
           (status = OK, body = DetailsResponse<WidgetDto>),
           (status = NOT_FOUND, body = taskies_contracts::ErrorResponse)
       )
   )]
   pub async fn get(
       State(state): State<AppState>,
       Path(widget_id): Path<String>,
   ) -> Result<Json<DetailsResponse<WidgetDto>>, HttpError> {
       let widget = state.widgets.get(&widget_id).await?;
       Ok(Json(DetailsResponse { data: widget.into() }))
   }
   ```

3. Merge the router in `apps/api/src/routes/mod.rs` (`.merge(widgets::router())`) and add a tag to `ApiDoc` in the same file.
4. Restart the API and refresh `/ui` to see the new operation.

Routes registered with `routes!` share one handler function per path and method, and `split_for_parts` turns the collected router into the axum `Router` plus the OpenAPI document.

## Health Routes (Reference)

See [`apps/api/src/routes/health.rs`](../apps/api/src/routes/health.rs) for the current example using `HealthResponse` and `ReadyResponse` from `taskies-contracts`.
