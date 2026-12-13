import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";

// Frontend Vite + API běžící v samostatném Bun procesu.
export default defineConfig({
  fmt: {},
  lint: {
    plugins: ["react", "typescript", "oxc"],
    rules: {
      "react/rules-of-hooks": "error",
      "react/only-export-components": ["warn", { allowConstantExport: true }],
    },
    options: { typeAware: true, typeCheck: true },
  },
  server: {
    allowedHosts: process.env.FREECODE_PREVIEW_HOST ? [process.env.FREECODE_PREVIEW_HOST] : [],
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.RBOARD_API_PORT ?? 3001}`,
        changeOrigin: false,
      },
    },
  },
  plugins: [react()],
});
