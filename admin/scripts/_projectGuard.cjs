// CommonJS fail-closed CLI target project resolver for legacy .cjs/.js admin scripts.
const fs = require('fs');
const path = require('path');

const PROJECT_ID_REGEX = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const BLOCKED_PATTERNS = ['pytest', 'runner', 'default', 'cloudbuild'];

function loadLocalDeployAliases() {
  const aliases = {};
  try {
    const envPath = path.resolve(__dirname, '../../.deploy.env');
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, 'utf8');
      for (const line of content.split(/\r?\n/)) {
        const match = line.match(/^\s*(DEV_PROJECT_ID|PROD_PROJECT_ID)\s*=\s*["']?([^"'\s#]+)["']?/);
        if (!match) continue;
        const [, key, val] = match;
        if (PROJECT_ID_REGEX.test(val) && !/^your-.*-project-id$/.test(val)) {
          if (key === 'DEV_PROJECT_ID') aliases.dev = val;
          if (key === 'PROD_PROJECT_ID') aliases.prod = val;
        }
      }
    }
  } catch {
    // Ignore local alias read errors
  }
  return aliases;
}

function isProductionProject(projectId) {
  if (!projectId) return true;
  const aliases = loadLocalDeployAliases();
  if (aliases.prod && projectId === aliases.prod) return true;
  if (aliases.dev && projectId === aliases.dev) return false;
  return !projectId.includes('dev') && !projectId.includes('test');
}

function resolveExplicitProjectId({
  argv = process.argv.slice(2),
  allowProduction = true,
  prodConfirmFlag = '--confirm-production',
  usage = '',
} = {}) {
  let rawProject = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--project=')) {
      rawProject = arg.slice('--project='.length).trim();
      break;
    }
    if (arg === '--project' && argv[i + 1]) {
      rawProject = argv[i + 1].trim();
      break;
    }
  }
  if (!rawProject) {
    rawProject = argv.find((a) => !a.startsWith('-')) || null;
  }

  if (!rawProject) {
    console.error('\n❌ CRITICAL ERROR: Explicit target project ID is required (no default fallback).');
    if (usage) console.error(`   Usage: ${usage}\n`);
    process.exit(1);
  }

  const projectId = rawProject.trim();
  if (!PROJECT_ID_REGEX.test(projectId)) {
    console.error(`\n🛑 INVALID PROJECT ID: '${projectId}' does not match GCP project ID format.\n`);
    process.exit(1);
  }
  if (BLOCKED_PATTERNS.some((p) => projectId.toLowerCase().includes(p))) {
    console.error(`\n🛑 SECURITY BLOCKED: Target project '${projectId}' matches a protected system/runner project!\n`);
    process.exit(1);
  }
  if (isProductionProject(projectId)) {
    if (!allowProduction) {
      console.error(`\n🛑 SAFETY ABORT: Refusing to run dev-only script against production project '${projectId}'.\n`);
      process.exit(1);
    }
    if (!argv.includes(prodConfirmFlag)) {
      console.error(`\n🛑 PRODUCTION SAFETY LOCK: Target project '${projectId}' is PRODUCTION.`);
      console.error(`   Pass explicit flag ${prodConfirmFlag} to proceed.\n`);
      process.exit(1);
    }
  }

  delete process.env.GCLOUD_PROJECT;
  delete process.env.GOOGLE_CLOUD_PROJECT;
  delete process.env.CLOUDSDK_CORE_PROJECT;
  process.env.GOOGLE_CLOUD_QUOTA_PROJECT = projectId;
  return projectId;
}

module.exports = { resolveExplicitProjectId, isProductionProject };
