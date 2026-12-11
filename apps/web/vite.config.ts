import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The Worker (API, RoomDO, Queue consumer) lives in ../worker. The Cloudflare
// plugin runs it in workerd during `vite dev`, and at build time bundles it
// together with this SPA, managing the asset directory itself.
// Select an environment with CLOUDFLARE_ENV=staging|production at build time.
export default defineConfig({
  plugins: [react(), cloudflare({ configPath: "../worker/wrangler.jsonc" })],
});
