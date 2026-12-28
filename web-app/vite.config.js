import fs from 'node:fs'
import path from 'node:path'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

function readLocalDeployEnv() {
  const result = {}
  try {
    const deployEnvPath = path.resolve(process.cwd(), '../.deploy.env')
    if (fs.existsSync(deployEnvPath)) {
      const content = fs.readFileSync(deployEnvPath, 'utf8')
      for (const line of content.split(/\r?\n/)) {
        const match = line.match(/^\s*(DEV_PROJECT_ID|PROD_PROJECT_ID)\s*=\s*["']?([^"'\s#]+)["']?/)
        if (match) result[match[1]] = match[2]
      }
    }
  } catch {
    // Ignore read errors; fallback guard still blocks dev/test project IDs in production builds.
  }
  return result
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');

  // Safety Assertion: If building for production, enforce target matches local .deploy.env PROD_PROJECT_ID (when configured),
  // never matches dev/test, and contains no App Check debug tokens.
  if (mode === 'production') {
    const projectId = env.VITE_PROJECT_ID || env.VITE_FIREBASE_PROJECT_ID;
    const localDeploy = readLocalDeployEnv();
    const expectedProd = localDeploy.PROD_PROJECT_ID;
    const configuredDev = localDeploy.DEV_PROJECT_ID;
    if (
      projectId &&
      ((expectedProd && expectedProd !== 'your-prod-project-id' && projectId !== expectedProd) ||
        (configuredDev && projectId === configuredDev) ||
        /(^|-)dev($|-)|(^|-)test($|-)/i.test(projectId))
    ) {
      throw new Error(
        `\n======================================================\n` +
        `[CRITICAL BUILD ERROR] Production build aborted!\n` +
        `Target projectId '${projectId}' is not permitted for a production build.\n` +
        `Ensure web-app/.env.production matches PROD_PROJECT_ID in local .deploy.env.\n` +
        `======================================================\n`
      );
    }
    if (env.VITE_APPCHECK_DEBUG_TOKEN) {
      throw new Error(
        `\n======================================================\n` +
        `[CRITICAL BUILD ERROR] Production build aborted!\n` +
        `VITE_APPCHECK_DEBUG_TOKEN found in production environment.\n` +
        `Debug tokens must never ship to production builds.\n` +
        `======================================================\n`
      );
    }
  }

  const buildTimestamp = Date.now();
  const emitVersionJsonPlugin = () => ({
    name: 'emit-version-json',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({ buildTimestamp }, null, 2) + '\n',
      });
    },
  });

  return {
    plugins: [react(), emitVersionJsonPlugin()],
    define: {
      __APP_BUILD_TIMESTAMP__: JSON.stringify(buildTimestamp),
    },
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: './src/test/setup.js',
      isolate: true,
      fileParallelism: false,
      coverage: {
        provider: 'v8',
        reporter: ['text', 'json-summary', 'json'],
        include: ['src/**/*.{js,jsx}'],
        exclude: [
          'src/test/**',
          'src/main.jsx',
          '**/*.test.{js,jsx}',
          '**/*.css',
          'src/assets/**',
        ],
      },
    },
  };
})
