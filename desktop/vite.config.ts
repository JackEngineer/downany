import fs from "node:fs";
import path from "node:path";
import { build as viteBuild, defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import electron from "vite-plugin-electron/simple";

function buildExtractAssets(): { name: string; closeBundle: () => Promise<void> } {
  return {
    name: "build-extract-assets",
    async closeBundle() {
      const outDir = path.resolve(__dirname, "dist-electron");
      fs.mkdirSync(outDir, { recursive: true });
      fs.copyFileSync(
        path.resolve(__dirname, "electron/extract.html"),
        path.join(outDir, "extract.html"),
      );
      fs.copyFileSync(path.resolve(__dirname, "electron/extractView.js"), path.join(outDir, "extractView.js"));
      fs.copyFileSync(path.resolve(__dirname, "build/icon.png"), path.join(outDir, "current-app-icon.png"));
      for (const file of ["brand-trayTemplate.png", "brand-trayTemplate@2x.png", "brand-tray.png", "brand-tray@2x.png"]) {
        fs.copyFileSync(path.resolve(__dirname, "electron/assets", file), path.join(outDir, file));
      }
      await viteBuild({
        configFile: false,
        build: {
          outDir,
          emptyOutDir: false,
          lib: {
            entry: path.resolve(__dirname, "electron/extractPreload.ts"),
            formats: ["cjs"],
            fileName: () => "extractPreload.js",
          },
          rollupOptions: {
            external: ["electron"],
          },
        },
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  root: path.resolve(__dirname, "renderer"),
  server: {
    fs: {
      allow: [path.resolve(__dirname, "..")],
    },
  },
  plugins: [
    react(),
    electron({
      main: {
        entry: path.resolve(__dirname, "electron/main.ts"),
        vite: {
          build: {
            outDir: path.resolve(__dirname, "dist-electron"),
            rollupOptions: {
              external: ["electron"],
            },
          },
          plugins: [buildExtractAssets()],
        },
      },
      preload: {
        input: path.resolve(__dirname, "electron/preload.ts"),
        vite: {
          build: {
            outDir: path.resolve(__dirname, "dist-electron"),
          },
        },
      },
      renderer: {},
    }),
  ],
  build: {
    outDir: path.resolve(__dirname, "dist"),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, "renderer/index.html"),
        settings: path.resolve(__dirname, "renderer/settings.html"),
        ...(mode === "development"
          ? {
              designSystem: path.resolve(
                __dirname,
                "renderer/design-system.html",
              ),
            }
          : {}),
      },
    },
  },
}));
