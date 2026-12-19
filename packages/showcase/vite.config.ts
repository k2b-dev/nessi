import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

export default defineConfig({
  worker: { format: "es" },
  plugins: [
    solid(),
    {
      // Translate Bun's file imports in the UI package to Vite asset URLs.
      name: "bun-file-url",
      enforce: "pre",
      transform(code, id) {
        if (id.includes("/@k2b/ui/") && id.endsWith(".js")) {
          return code.replace(/" with \{ type: "file" \}/g, '?url&inline"');
        }
      },
    },
  ],
});
