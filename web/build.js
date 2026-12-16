import { build } from 'esbuild';

await build({
  entryPoints: { login: 'web/login.jsx', panel: 'web/panel.jsx' },
  outdir: 'private/assets',
  bundle: true,
  minify: true,
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
});
