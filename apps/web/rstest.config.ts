import { pluginReact } from "@rsbuild/plugin-react";
import { defineConfig } from "@rstest/core";

// Tests run in Node; the React plugin compiles JSX the way the app build does.
export default defineConfig({
  plugins: [pluginReact()],
  resolve: {
    alias: {
      "@web": new URL("./src", import.meta.url).pathname,
    },
  },
});
