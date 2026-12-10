import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    hmr: false,
    fs: { deny: ['.env', '.env.*', '*.{crt,pem,key,token}', '**/.git/**', '**/data/**', '**/*.sqlite*'] },
  },
});
