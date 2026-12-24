import { readdirSync, writeFileSync } from "node:fs";
import { defineConfig } from "vite";

/**
 * Cloudflare `_headers`: cache each hashed asset forever. They are listed one
 * by one because a rule for `/assets/*` also covers files that aren't there,
 * and would pin the 404 for a previous deploy's asset in browsers for a year.
 */
const cacheAssets = {
  name: "cache-assets",
  apply: "build" as const,
  closeBundle() {
    const rules = readdirSync("dist/assets").map(
      (file) => `/assets/${file}\n  Cache-Control: public, max-age=31536000, immutable\n`,
    );
    writeFileSync("dist/_headers", rules.join(""));
  },
};

export default defineConfig({
  plugins: [cacheAssets],
  build: {
    target: "es2022",
    sourcemap: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          // MapLibre is most of the page's JS and changes only on upgrades.
          // In its own chunk it stays cached (assets are served immutable)
          // across deploys that touch just the app.
          groups: [{ name: "maplibre", test: /node_modules[\\/]maplibre-gl[\\/]/ }],
        },
      },
    },
  },
  worker: {
    format: "es",
  },
  server: {
    port: 5173,
    strictPort: true,
  },
  preview: {
    port: 4173,
    strictPort: true,
  },
});
