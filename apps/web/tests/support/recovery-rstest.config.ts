import { defineConfig } from "@rstest/core";
import base from "../../rstest.config";

export default defineConfig({
  ...base,
  include: ["tests/sync/recovery.live.ts"],
});
