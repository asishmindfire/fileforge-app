import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // Reads the repo's .env.local (same file the API uses). Only used here, in Node, by the dev proxy:
  // nothing without a VITE_ prefix ever reaches the browser bundle.
  const env = loadEnv(mode, '../../', '');

  return {
    devtools: {
      // Remove this `apply` property to enable devtools for build as well
      apply: 'serve',
    },
    plugins: [react()],
    server: {
      // The app always calls the relative path /api (8.1).
      // Locally Vite forwards it to the API on port 3000; on AWS, CloudFront routes /api/* to the ALB.
      // Same origin in both cases, so API calls never need CORS.
      proxy: {
        '/api': {
          target: env.API_URL ?? 'http://localhost:3000',
          // The API wants x-api-key on POST routes (plan 5.8). The proxy adds it, so the key is never
          // in the browser. On AWS, CloudFront adds it as an origin custom header (Phase 13).
          headers: env.API_KEY ? { 'x-api-key': env.API_KEY } : {},
        },
      },
    },
  };
});
