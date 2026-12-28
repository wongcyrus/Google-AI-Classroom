#!/bin/bash
set -euo pipefail

# ==============================================================================
# Instant Environment Switcher (Dev <-> Prod)
# Hardened: Never overwrites tracked functions/config.js or cors.json with
# stale/wildcard inline templates; uses exact project allowlist matching.
# ==============================================================================

if [ $# -lt 1 ] || [ -z "${1:-}" ]; then
    echo "🚨 ERROR: Explicit environment target is required (dev or prod)."
    echo "Usage: ./switch-env.sh <dev|prod>"
    exit 1
fi

ENV_TARGET="$1"

case "$ENV_TARGET" in
  dev|development|it114115-dev-2026)
    PROJECT_ID="it114115-dev-2026"
    ENV_FILE="web-app/.env.dev"
    ENV_NAME="Development"
    FIREBASE_ALIAS="dev"
    IS_DEV_ENV="true"
    ;;
  prod|production|it114115-2627)
    PROJECT_ID="it114115-2627"
    ENV_FILE="web-app/.env.prod"
    ENV_NAME="Production"
    FIREBASE_ALIAS="prod"
    IS_DEV_ENV="false"
    ;;
  *)
    echo "🚨 CRITICAL SAFETY ABORT: Target environment '$ENV_TARGET' is not permitted in this repo!"
    echo "Allowed targets: dev (it114115-dev-2026), prod (it114115-2627)"
    exit 1
    ;;
esac

# Exact allowlist double-check (never regex =~)
case "$PROJECT_ID" in
  it114115-dev-2026|it114115-2627) ;;
  *)
    echo "🚨 CRITICAL SAFETY ABORT: Target project '$PROJECT_ID' is not permitted!"
    exit 1
    ;;
esac

echo "=========================================================="
echo "🔄 Switching active environment to: $ENV_NAME ($PROJECT_ID)"
echo "=========================================================="

# 1. Switch Firebase CLI active project
firebase use "$FIREBASE_ALIAS" 2>/dev/null || firebase use "$PROJECT_ID"

# Export environment variables for current subshell to protect global gcloud config
export CLOUDSDK_CORE_PROJECT="$PROJECT_ID"
export GOOGLE_CLOUD_PROJECT="$PROJECT_ID"
export GCLOUD_PROJECT="$PROJECT_ID"

# 2. Copy the active web-app/.env and mode-specific files
if [ ! -f "$ENV_FILE" ]; then
    echo "🚨 CRITICAL ERROR: Environment file '$ENV_FILE' not found! Aborting switch."
    exit 1
fi
cp "$ENV_FILE" web-app/.env
cp "$ENV_FILE" web-app/.env.development
cp "$ENV_FILE" web-app/.env.production
echo "📄 Synchronized $ENV_FILE -> web-app/.env, .env.development, and .env.production"

# 2b. Check Google Drive OAuth Client ID configuration
if ! grep -q "^VITE_GOOGLE_CLIENT_ID=[a-zA-Z0-9]" "$ENV_FILE" 2>/dev/null; then
    echo "⚠️  [WARNING] VITE_GOOGLE_CLIENT_ID is not configured in $ENV_FILE"
    echo "   -> Direct Google Drive upload in Teacher Lecture Recordings will be disabled."
else
    echo "✅ Google Drive integration configured (VITE_GOOGLE_CLIENT_ID detected)."
fi

# 2c. Sync domain configuration to functions/*/.env.$PROJECT_ID (only codebases with package.json)
STUDENT_DOMAINS_RAW=$(grep -E "^VITE_STUDENT_DOMAINS=" "$ENV_FILE" 2>/dev/null | cut -d'=' -f2- | tr -d '\r"' || true)
TEACHER_DOMAINS_RAW=$(grep -E "^VITE_TEACHER_DOMAINS=" "$ENV_FILE" 2>/dev/null | cut -d'=' -f2- | tr -d '\r"' || true)
CUSTOM_DOMAINS_RAW=$(grep -E "^VITE_CUSTOM_DOMAINS=" "$ENV_FILE" 2>/dev/null | cut -d'=' -f2- | tr -d '\r"' || true)

for d in functions/*/ ; do
    if [ -f "${d}package.json" ]; then
        FUNC_ENV_FILE="${d}.env.${PROJECT_ID}"
        : > "$FUNC_ENV_FILE"
        [ -n "$STUDENT_DOMAINS_RAW" ] && echo "STUDENT_EMAIL_DOMAINS=$STUDENT_DOMAINS_RAW" >> "$FUNC_ENV_FILE"
        [ -n "$TEACHER_DOMAINS_RAW" ] && echo "TEACHER_EMAIL_DOMAINS=$TEACHER_DOMAINS_RAW" >> "$FUNC_ENV_FILE"
        [ -n "$CUSTOM_DOMAINS_RAW" ] && echo "CUSTOM_DOMAINS=$CUSTOM_DOMAINS_RAW" >> "$FUNC_ENV_FILE"
        if [ "$IS_DEV_ENV" = "true" ]; then
            echo "ALLOW_LOCALHOST_ORIGINS=true" >> "$FUNC_ENV_FILE"
        fi
    fi
done
if [ -n "$CUSTOM_DOMAINS_RAW" ]; then
    echo "✅ Custom domain(s) configured for Identity Platform & Passkeys: $CUSTOM_DOMAINS_RAW"
fi

# 3. Propagate tracked functions/config.js (single source of truth) ONLY to real function codebases
if [ ! -f "functions/config.js" ]; then
    echo "🚨 CRITICAL ERROR: functions/config.js not found!"
    exit 1
fi
SYNCED_COUNT=0
for d in functions/*/ ; do
    if [ -f "${d}package.json" ]; then
        cp functions/config.js "${d}config.js"
        SYNCED_COUNT=$((SYNCED_COUNT + 1))
    fi
done
echo "⚙️ Synchronized tracked functions/config.js to $SYNCED_COUNT function codebases"

# 4. Generate strictly origin-allowlisted cors.json (never wildcard "*")
node -e '
  const fs = require("fs");
  const projectId = process.argv[1];
  const isDev = process.argv[2] === "true";
  const customRaw = process.argv[3] || "";
  const customOrigins = customRaw
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
    .filter(Boolean)
    .map((h) => `https://${h}`);
  const origins = [
    ...new Set([
      `https://${projectId}.web.app`,
      `https://${projectId}.firebaseapp.com`,
      ...customOrigins,
      ...(isDev ? ["http://localhost:5173", "http://localhost:3000", "http://127.0.0.1:5173"] : []),
    ]),
  ];
  const cors = [
    {
      origin: origins,
      method: ["GET", "POST", "PUT", "DELETE", "HEAD"],
      maxAgeSeconds: 3600,
      responseHeader: ["Content-Type", "Authorization", "x-goog-resumable", "x-goog-meta-*"],
    },
  ];
  fs.writeFileSync("cors.json", JSON.stringify(cors, null, 2) + "\n");
' "$PROJECT_ID" "$IS_DEV_ENV" "$CUSTOM_DOMAINS_RAW"
echo "🌐 Updated origin-allowlisted cors.json for $PROJECT_ID"

echo "=========================================================="
echo "✅ Active Environment: $ENV_NAME"
echo "🌐 Live App URL:       https://${PROJECT_ID}.web.app"
echo "⚙️ Firebase Console:   https://console.firebase.google.com/project/${PROJECT_ID}/overview"
echo "=========================================================="
