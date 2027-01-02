import { defineConfig } from "@rstest/core";
import base from "#rstest";

export default defineConfig({
  ...base,
  include: ["tests/sync/recovery.live.ts"],
});
