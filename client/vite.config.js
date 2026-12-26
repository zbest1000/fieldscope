import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3100,
    proxy: {
      // Object form keeps the browser's Host header (the string form rewrites
      // it), which the server compares with Origin.
      '/api': { target: 'http://localhost:25100' },
      '/socket.io': { target: 'http://localhost:25100', ws: true },
    },
  },
});
