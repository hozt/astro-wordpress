/**
 * @file astro.config.mjs
 * @description Astro build configuration: static output mode, Pagefind search integration,
 *   and SCSS modern compiler.
 *
 *   Image service is set to passthrough because images are pre-fetched and optimized
 *   by fetchAndSaveImages.js (using Sharp) during `npm run fetch`. Astro's built-in
 *   image optimizer is not needed — the locally cached WebP files are served directly.
 *
 *   SSR endpoints (admin-menu, instagram, api/contact) are handled by Cloudflare Pages
 *   Functions in the `functions/` directory — no adapter needed.
 *
 *   No `vite.define` block is needed for env vars: Astro loads the whole build-process
 *   environment into `import.meta.env`, so anything set where `astro build` runs is
 *   already readable. See CLAUDE.md ("Build-time env vars").
 */
import { defineConfig } from 'astro/config';
import pagefind from "astro-pagefind";
import { passthroughImageService } from 'astro/config';

const site = process.env.SITE_URL;

export default defineConfig({
  output: 'static',
  image: {
    service: passthroughImageService()
  },
  vite: {
    ssr: {
      external: ['sharp']
    },
    css: {
      preprocessorOptions: {
        scss: {
          api: "modern-compiler"
        }
      }
    },
    resolve: {
      preserveSymlinks: true
    }
  },
  integrations: [
    pagefind()
  ],
  site: site,
});
