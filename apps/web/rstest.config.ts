import { pluginReact } from "@rsbuild/plugin-react";
import { defineConfig } from "@rstest/core";

// Tests run in Node; the React plugin compiles JSX the way the app build does.
export default defineConfig({
  include: ["tests/**/*.test.{ts,tsx}"],
  plugins: [pluginReact()],
  resolve: {
    alias: {
      "@test": new URL("./tests/support", import.meta.url).pathname,
      "@web": new URL("./src", import.meta.url).pathname,
    },
  },
});
