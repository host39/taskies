---
paths:
  - "**/*.{ts,tsx,js,mjs}"
---

# Import Paths (TypeScript)

Never use `./` or `../` in imports or re-exports. Biome enforces this.

**Cross-package**: use the published name `@taskies/<package>` (for example `@taskies/contracts`).

**Within-package**: use `@<short-name>/<path-from-src>`, such as `@web/` or `@contracts/`. For standalone Node scripts, use a `#` alias declared in the nearest package’s `imports` map.

```typescript
// BAD
import { TaskiesAdapter } from "./taskies";
import { healthResponseSchema } from "../../../packages/contracts/ts/index";

// GOOD
import { TaskiesAdapter } from "@web/sync/taskies";
import { healthResponseSchema } from "@taskies/contracts";
```

New packages: add `"@<short-name>/*"` to the **root** `tsconfig.json` `paths`, plus an alias in `apps/web/rsbuild.config.ts` and `apps/web/tsconfig.json` when the web app needs it. Cross-package imports use workspace `dependencies` and `package.json` `exports`, not tsconfig paths alone. Does not apply to `package.json` exports, `node_modules`, or `packages/contracts/ts/generated/` (ts-rs writes those files with relative imports and Biome ignores the folder).

Rust has its own rule: `rust-imports`.

## No Inline Import Type Queries

Do not use TypeScript import type queries (`import("module").Type` or `typeof import("module")`) in type positions. Import types at the top of the file instead. Indexed access on imported types (for example `HealthResponse["status"]`) is fine.

```typescript
// BAD
type Props = {
  health: import("@taskies/contracts").HealthResponse;
};

// GOOD
import type { HealthResponse } from "@taskies/contracts";

type Props = {
  health: HealthResponse;
};
```
