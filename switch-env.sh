#!/bin/bash
set -euo pipefail

# ==============================================================================
# Instant Environment Switcher (Dev <-> Prod)
# Hardened: Reads project IDs exclusively from local gitignored .deploy.env so
# real GCP project IDs and live URLs are never committed to source control.
# ==============================================================================

if [ $# -lt 1 ] || [ -z "${1:-}" ]; then
    echo "🚨 ERROR: Explicit environment target is required (dev or prod)."
    echo "Usage: ./switch-env.sh <dev|prod>"
    exit 1
fi

if [ ! -f ".deploy.env" ]; then
    echo "🚨 CRITICAL SAFETY ABORT: Local .deploy.env not found!"
    echo "   Copy .deploy.env.example to .deploy.env and configure DEV_PROJECT_ID / PROD_PROJECT_ID."
    exit 1
fi

# shellcheck disable=SC1091
source ".deploy.env"
DEV_PROJECT_ID="${DEV_PROJECT_ID:-}"
PROD_PROJECT_ID="${PROD_PROJECT_ID:-}"

is_valid_configured_project() {
    local pid="$1"
    [ -n "$pid" ] &&
        [[ "$pid" != your-*-project-id ]] &&
        [[ "$pid" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]]
}

ENV_TARGET="$1"
PROJECT_ID=""
ENV_FILE=""
ENV_NAME=""
FIREBASE_ALIAS=""
IS_DEV_ENV="false"

if [ "$ENV_TARGET" = "dev" ] || [ "$ENV_TARGET" = "development" ] || { is_valid_configured_project "$DEV_PROJECT_ID" && [ "$ENV_TARGET" = "$DEV_PROJECT_ID" ]; }; then
    if ! is_valid_configured_project "$DEV_PROJECT_ID"; then
        echo "🚨 CRITICAL SAFETY ABORT: DEV_PROJECT_ID is not validly configured in .deploy.env."
        exit 1
    fi
    PROJECT_ID="$DEV_PROJECT_ID"
    ENV_FILE="web-app/.env.dev"
    ENV_NAME="Development"
    FIREBASE_ALIAS="dev"
    IS_DEV_ENV="true"
elif [ "$ENV_TARGET" = "prod" ] || [ "$ENV_TARGET" = "production" ] || { is_valid_configured_project "$PROD_PROJECT_ID" && [ "$ENV_TARGET" = "$PROD_PROJECT_ID" ]; }; then
    if ! is_valid_configured_project "$PROD_PROJECT_ID"; then
        echo "🚨 CRITICAL SAFETY ABORT: PROD_PROJECT_ID is not validly configured in .deploy.env."
        exit 1
    fi
    PROJECT_ID="$PROD_PROJECT_ID"
    ENV_FILE="web-app/.env.prod"
    ENV_NAME="Production"
    FIREBASE_ALIAS="prod"
    IS_DEV_ENV="false"
else
    echo "🚨 CRITICAL SAFETY ABORT: Target environment '$ENV_TARGET' is not permitted by .deploy.env!"
    echo "Usage: ./switch-env.sh <dev|prod>"
    exit 1
fi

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
STUDENT_REGEX_RAW=$(grep -E "^VITE_STUDENT_USERNAME_REGEX=" "$ENV_FILE" 2>/dev/null | cut -d'=' -f2- | tr -d '\r"' || true)
TEACHER_REGEX_RAW=$(grep -E "^VITE_TEACHER_USERNAME_REGEX=" "$ENV_FILE" 2>/dev/null | cut -d'=' -f2- | tr -d '\r"' || true)
DEFAULT_TO_STUDENT_RAW=$(grep -E "^VITE_DEFAULT_TO_STUDENT=" "$ENV_FILE" 2>/dev/null | cut -d'=' -f2- | tr -d '\r"' || true)
DISABLE_SELF_SIGNUP_RAW=$(grep -E "^VITE_DISABLE_SELF_SIGNUP=" "$ENV_FILE" 2>/dev/null | cut -d'=' -f2- | tr -d '\r"' || true)

for d in functions/*/ ; do
    if [ -f "${d}package.json" ]; then
        FUNC_ENV_FILE="${d}.env.${PROJECT_ID}"
        : > "$FUNC_ENV_FILE"
        [ -n "$STUDENT_DOMAINS_RAW" ] && echo "STUDENT_EMAIL_DOMAINS=$STUDENT_DOMAINS_RAW" >> "$FUNC_ENV_FILE"
        [ -n "$TEACHER_DOMAINS_RAW" ] && echo "TEACHER_EMAIL_DOMAINS=$TEACHER_DOMAINS_RAW" >> "$FUNC_ENV_FILE"
        [ -n "$CUSTOM_DOMAINS_RAW" ] && echo "CUSTOM_DOMAINS=$CUSTOM_DOMAINS_RAW" >> "$FUNC_ENV_FILE"
        [ -n "$STUDENT_REGEX_RAW" ] && echo "STUDENT_USERNAME_REGEX=$STUDENT_REGEX_RAW" >> "$FUNC_ENV_FILE"
        [ -n "$TEACHER_REGEX_RAW" ] && echo "TEACHER_USERNAME_REGEX=$TEACHER_REGEX_RAW" >> "$FUNC_ENV_FILE"
        [ -n "$DEFAULT_TO_STUDENT_RAW" ] && echo "DEFAULT_TO_STUDENT=$DEFAULT_TO_STUDENT_RAW" >> "$FUNC_ENV_FILE"
        [ -n "$DISABLE_SELF_SIGNUP_RAW" ] && echo "DISABLE_SELF_SIGNUP=$DISABLE_SELF_SIGNUP_RAW" >> "$FUNC_ENV_FILE"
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
