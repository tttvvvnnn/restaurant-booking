import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";
import node from "@astrojs/node";
import react from "@astrojs/react";
export function config(target) {
  return defineConfig({
    output: "server",
    publicDir: fileURLToPath(new URL("./guest/public/", import.meta.url)),
    adapter: node({ mode: "standalone" }),
    integrations: target === "chooser" ? [] : [react()],
    vite: { server: { fs: { allow: [fileURLToPath(new URL("../", import.meta.url))] } } },
  });
}
