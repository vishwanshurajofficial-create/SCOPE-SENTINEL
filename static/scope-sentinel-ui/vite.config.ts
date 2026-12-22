import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

// Build target is injected at build time via --mode flag:
//   npm run dev          → VITE_BUILD_TARGET='local' (dev server)
//   npm run build:forge  → VITE_BUILD_TARGET='forge' (production Forge artifact)
//   npm run preview      → VITE_BUILD_TARGET='local' (local preview of build)
// Without the flag, defaults to 'local' — never silently becomes Forge-hosted.
const buildTarget = process.env.VITE_BUILD_TARGET ?? 'local';

export default defineConfig({
  plugins: [react()],
  root: path.resolve(__dirname),
  base: './',
  build: {
    outDir: path.resolve(__dirname, 'build'),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    open: false,
  },
  define: {
    'import.meta.env.VITE_BUILD_TARGET': JSON.stringify(buildTarget),
  },
});
