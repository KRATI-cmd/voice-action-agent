/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev: the page runs on :5173 and forwards /api to the Express server, so there is no CORS or tunnel setup.
export default defineConfig({
  plugins: [react()],
  server: { host: true, port: 5173, allowedHosts: [".trycloudflare.com"], proxy: { "/api": "http://localhost:3001" } },
  test: { environment: "jsdom", globals: true, setupFiles: ["./src/setupTests.ts"], pool: "vmThreads" },
});
