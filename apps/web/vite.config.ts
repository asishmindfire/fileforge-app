import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  devtools: {
    // Remove this `apply` property to enable devtools for build as well
    apply: 'serve',
  },
  plugins: [react()],
  server: {
    // The app always calls the relative path /api.
    // Locally Vite forwards it to the API on port 3000; on AWS, CloudFront routes /api/* to the ALB.
    proxy: {
      '/api': 'http://localhost:3000',
    },
  },
})
