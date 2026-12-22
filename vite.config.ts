import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudflare } from '@cloudflare/vite-plugin';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';
import { defineConfig, type Plugin } from 'vite';
import { CATALOG_FILES } from './worker/catalog.ts';

const repoRoot = dirname(fileURLToPath(import.meta.url));

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Hosts keep the MCP App page they were served: ChatGPT stores a copy with
 * each conversation. A copy that names this build's hashed bundles runs this
 * build forever, or nothing once a deploy removes them. So the built page
 * names two stable files instead, /mcp-app/app.js and /mcp-app/app.css, which
 * import the hashed entries. They are revalidated on every load (_headers),
 * so any copy a host kept runs the current build.
 */
function mcpAppLoader(): Plugin {
  return {
    name: 'mcp-app-loader',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const page = bundle['mcp-app/index.html'];
        if (page?.type !== 'asset') return;
        const scripts: string[] = [];
        const styles: string[] = [];
        const html = String(page.source)
          .replace(/\n\s*<script type="module" crossorigin src="\/(assets\/[^"]+\.js)"><\/script>/g, (_, src) => {
            scripts.push(src);
            return '';
          })
          .replace(/\n\s*<link rel="stylesheet" crossorigin href="\/(assets\/[^"]+\.css)">/g, (_, href) => {
            styles.push(href);
            return '';
          });
        if (!scripts.length || html.includes('/assets/')) this.error('mcp-app/index.html: unexpected asset tags');
        // Relative to /mcp-app/, so they resolve against our origin from
        // inside the host's frame.
        const js = scripts.map(src => `import '../${src}';\n`).join('');
        const css = styles.map(href => `@import url('../${href}');\n`).join('');
        this.emitFile({ type: 'asset', fileName: 'mcp-app/app.js', source: js });
        this.emitFile({ type: 'asset', fileName: 'mcp-app/app.css', source: css });
        page.source = html.replace(
          '</head>',
          '  <script type="module" crossorigin src="/mcp-app/app.js"></script>\n' +
            '  <link rel="stylesheet" crossorigin href="/mcp-app/app.css">\n</head>',
        );
      },
    },
  };
}

/**
 * The AI Catalog as static files under /.well-known (worker/catalog.ts), so
 * the asset server answers for them and the Worker never runs there. Served
 * by the dev server too, which has no build output to read them from.
 */
function aiCatalog(): Plugin {
  return {
    name: 'ai-catalog',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const body = CATALOG_FILES[(req.url ?? '').split('?')[0].slice(1)];
        if (body === undefined) return next();
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(body);
      });
    },
    generateBundle() {
      if (this.environment.name !== 'client') return;
      for (const [fileName, source] of Object.entries(CATALOG_FILES)) {
        this.emitFile({ type: 'asset', fileName, source });
      }
    },
  };
}

/**
 * Adapts the root HTML for Nimi Desktop (`managed-web`) and Hosted Web (`web`):
 * - Marks `<html data-nimi-app="1">` so `theme.js` keeps full interactive UI even in embedded shells.
 * - Strips standalone web-only PWA manifest links.
 * - Rewrites `/about/` to the external upstream docs page so packaged builds never hit a missing route.
 * - Rewrites remaining root-relative favicon/icon paths to relative paths for Desktop `managed-web`.
 */
function nimiHtmlAdjust(isWebCarrier: boolean): Plugin {
  return {
    name: 'nimi-html-adjust',
    transformIndexHtml: (html: string) => {
      let next = html
        .replace(/<html lang="en">/, '<html lang="en" data-nimi-app="1">')
        .replace(/<link rel="manifest"[^>]*>\s*/, '')
        .replace(/<link rel="alternate" type="text\/plain" href="\.?\/llms\.txt"[^>]*>\s*/, '')
        .replace(
          /<a id="about-link" href="\/about\/">about<\/a>/,
          '<a id="about-link" href="https://equation.io/about/" target="_blank" rel="noopener">about</a>',
        );
      if (!isWebCarrier) {
        next = next
          .replace(/href="\/icon\.svg"/g, 'href="./icon.svg"')
          .replace(/href="\/apple-touch-icon\.png"/g, 'href="./apple-touch-icon.png"');
      }
      return next;
    },
  };
}

export default defineConfig(({ mode }) => {
  // Upstream Cloudflare Worker + multi-page marketing build remains available via `--mode cloudflare`.
  if (mode === 'cloudflare') {
    return {
      root: 'web',
      html: {
        additionalAssetSources: {
          script: {
            srcAttributes: ['src'],
            filter: ({ attributes }) => attributes.type !== 'module',
          },
        },
      },
      server: process.env.PORT ? { port: Number(process.env.PORT), strictPort: true } : undefined,
      build: {
        outDir: '../dist-web',
        emptyOutDir: true,
        assetsInlineLimit: file => (/\.(woff2?|ttf|otf)$/.test(file) ? false : undefined),
      },
      environments: {
        client: {
          build: {
            rollupOptions: {
              input: {
                main: fileURLToPath(new URL('web/index.html', import.meta.url)),
                mcpApp: fileURLToPath(new URL('web/mcp-app/index.html', import.meta.url)),
                about: fileURLToPath(new URL('web/about/index.html', import.meta.url)),
                privacy: fileURLToPath(new URL('web/privacy/index.html', import.meta.url)),
                terms: fileURLToPath(new URL('web/terms/index.html', import.meta.url)),
                notFound: fileURLToPath(new URL('web/404.html', import.meta.url)),
              },
            },
          },
        },
      },
      plugins: [
        mcpAppLoader(),
        aiCatalog(),
        cloudflare({
          configPath: '../wrangler.jsonc',
        }),
      ],
    };
  }

  const isWebRelease = mode === 'web-release';
  const isWebCarrier = mode === 'web' || isWebRelease || process.env.NIMI_APP_CARRIER === 'web';
  const outDir = resolve(repoRoot, isWebCarrier ? 'dist/web' : 'dist/renderer');
  const releaseVersion = process.env.NIMI_WEB_VERSION?.trim() || readPackageVersion();
  const assetPrefix = isWebRelease ? `_releases/${releaseVersion}/assets` : 'assets';

  return {
    root: 'web',
    base: isWebCarrier ? '/' : './',
    html: {
      additionalAssetSources: {
        // Hash classic theme.js as an asset, preserving pre-paint execution.
        script: {
          srcAttributes: ['src'],
          filter: ({ attributes }) => attributes.type !== 'module',
        },
      },
    },
    define: {
      'import.meta.env.VITE_NIMI_MODE': JSON.stringify('1'),
    },
    server: process.env.PORT ? { port: Number(process.env.PORT), strictPort: true } : undefined,
    ...(isWebRelease
      ? {
          worker: {
            format: 'es' as const,
            rollupOptions: {
              output: {
                entryFileNames: `${assetPrefix}/[name]-[hash].js`,
                chunkFileNames: `${assetPrefix}/[name]-[hash].js`,
                assetFileNames: `${assetPrefix}/[name]-[hash][extname]`,
              },
            },
          },
        }
      : {}),
    build: {
      outDir,
      emptyOutDir: true,
      assetsDir: assetPrefix,
      sourcemap: false,
      assetsInlineLimit: file => (/\.(woff2?|ttf|otf)$/.test(file) ? false : undefined),
      rollupOptions: {
        input: {
          main: fileURLToPath(new URL('web/index.html', import.meta.url)),
        },
        ...(isWebRelease
          ? {
              output: {
                entryFileNames: `${assetPrefix}/[name]-[hash].js`,
                chunkFileNames: `${assetPrefix}/[name]-[hash].js`,
                assetFileNames: `${assetPrefix}/[name]-[hash][extname]`,
              },
            }
          : {}),
      },
    },
    plugins: [
      nimiAppVitePlugin({
        root: repoRoot,
        ...(isWebRelease ? { release: true } : {}),
        ...(isWebCarrier ? { env: { NIMI_APP_CARRIER: 'web' } } : {}),
      }),
      nimiHtmlAdjust(isWebCarrier),
    ],
  };
});
