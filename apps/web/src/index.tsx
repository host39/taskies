import { loadDomain } from "@taskies/wasm";
import { ErrorBoundary } from "@web/components/Error/ErrorBoundary";
import { Layout } from "@web/components/Layout/Base";
import { DefaultLoading } from "@web/components/Suspense/DefaultLoading";
import { log } from "@web/logging";
import { AppRouter } from "@web/routes";
import React, { Suspense } from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";

const rootEl = document.getElementById("root");

// The task rules run in WebAssembly; load them once before the first render.
loadDomain()
  .then(() => {
    if (!rootEl) {
      return;
    }
    ReactDOM.createRoot(rootEl).render(
      <React.StrictMode>
        <BrowserRouter>
          <ErrorBoundary>
            <Layout>
              <Suspense fallback={<DefaultLoading />}>
                <AppRouter />
              </Suspense>
            </Layout>
          </ErrorBoundary>
        </BrowserRouter>
      </React.StrictMode>
    );
  })
  .catch((error: unknown) => {
    log("error", "web.domain.load.failed", { error: String(error) });
  });
