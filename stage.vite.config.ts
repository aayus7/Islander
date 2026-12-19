import { defineConfig, mergeConfig } from "vite";
import base from "./vite.config";
// The recording stage (showcase/stage.html), built like the website's live island: production
// React, minified. Recordings then run exactly what the site and the app ship.
// `npx vite build --config stage.vite.config.ts`, then serve dist-stage/ (see showcase/record.py).
export default mergeConfig(base, defineConfig({
  build: { outDir: "dist-stage", emptyOutDir: true, copyPublicDir: true, rollupOptions: { input: "showcase/stage.html" } },
}));
