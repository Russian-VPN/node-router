import { build } from 'esbuild';

await build({
  entryPoints: { login: 'web/login.jsx', panel: 'web/panel.jsx', 'map-globe': 'web/map-globe.js' },
  format: 'esm',
  external: ['/map-globe.js'],
  outdir: 'private/assets',
  bundle: true,
  minify: true,
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
});
