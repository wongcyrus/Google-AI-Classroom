#!/bin/bash
set -euo pipefail # Fail closed on any command, undefined var, or pipe failure

# Load local-only project ID mapping (never hardcoded in tracked files!)
if [ ! -f ".deploy.env" ]; then
    echo "🚨 CRITICAL SAFETY ABORT: Local .deploy.env not found!"
    echo "   Copy .deploy.env.example to .deploy.env and set DEV_PROJECT_ID / PROD_PROJECT_ID."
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

# Require explicit environment selector or --project <id>
ENV_ARG=""
if [ $# -ge 1 ] && { [ "$1" = "dev" ] || [ "$1" = "development" ] || [ "$1" = "prod" ] || [ "$1" = "production" ]; }; then
    ENV_ARG="$1"
    shift
fi

# Detect target project ID safely
TARGET_PROJECT=""
if [ "$ENV_ARG" = "dev" ] || [ "$ENV_ARG" = "development" ]; then
    TARGET_PROJECT="$DEV_PROJECT_ID"
elif [ "$ENV_ARG" = "prod" ] || [ "$ENV_ARG" = "production" ]; then
    TARGET_PROJECT="$PROD_PROJECT_ID"
fi

PREV_ARG=""
for arg in "$@"; do
    if [ "$PREV_ARG" = "--project" ]; then
        TARGET_PROJECT="$arg"
    fi
    PREV_ARG="$arg"
done

if ! is_valid_configured_project "$TARGET_PROJECT"; then
    echo "🚨 CRITICAL SAFETY ABORT: Valid target environment/project is required."
    echo "Usage: ./deploy.sh <dev|prod> [targets...]"
    exit 1
fi

# Exact allowlist validation against .deploy.env (never regex =~)
IS_DEV_PROJECT="false"
if is_valid_configured_project "$DEV_PROJECT_ID" && [ "$TARGET_PROJECT" = "$DEV_PROJECT_ID" ]; then
    IS_DEV_PROJECT="true"
elif is_valid_configured_project "$PROD_PROJECT_ID" && [ "$TARGET_PROJECT" = "$PROD_PROJECT_ID" ]; then
    IS_DEV_PROJECT="false"
else
    echo "🚨 CRITICAL SAFETY ABORT: Target project '$TARGET_PROJECT' is not configured in .deploy.env!"
    exit 1
fi

echo "🚀 Target Project for deployment: $TARGET_PROJECT"

# Always synchronize .env, functions/config.js, and allowlisted cors.json for TARGET_PROJECT
if [ "$IS_DEV_PROJECT" = "true" ]; then
    ./switch-env.sh dev
else
    ./switch-env.sh prod
fi

# Export subshell environment variables to strictly bind GCP operations without altering global gcloud config
export CLOUDSDK_CORE_PROJECT="$TARGET_PROJECT"
export GOOGLE_CLOUD_PROJECT="$TARGET_PROJECT"
export GCLOUD_PROJECT="$TARGET_PROJECT"

echo "Installing functions dependencies (locked)..."
for d in functions/*/ ; do
    if [ -f "${d}package.json" ]; then
        if [ -f "${d}package-lock.json" ]; then
            (cd "$d" && npm ci)
        else
            (cd "$d" && npm install)
        fi
    fi
done

echo "Building web app..."
ACTIVE_ENV_FILE="web-app/.env.prod"
if [ "$IS_DEV_PROJECT" = "true" ]; then
    ACTIVE_ENV_FILE="web-app/.env.dev"
fi
if [ -f "$ACTIVE_ENV_FILE" ] && ! grep -q "^VITE_GOOGLE_CLIENT_ID=[a-zA-Z0-9]" "$ACTIVE_ENV_FILE" 2>/dev/null; then
    echo "⚠️  [NOTICE] VITE_GOOGLE_CLIENT_ID is not configured in $ACTIVE_ENV_FILE (Drive upload disabled)."
fi

if [ "$IS_DEV_PROJECT" = "false" ]; then
    (cd web-app && npm ci && npm run build:prod)
else
    (cd web-app && npm ci && npm run build:dev)
fi

# Parse extra arguments
TARGETS=()
OTHER_ARGS=()
SKIP_NEXT=false
for ((i=1; i<=$#; i++)); do
    if [ "$SKIP_NEXT" = true ]; then
        SKIP_NEXT=false
        continue
    fi
    arg="${!i}"
    if [ "$arg" = "--only" ]; then
        next_idx=$((i+1))
        next_arg="${!next_idx:-}"
        if [ -n "$next_arg" ]; then
            IFS=',' read -ra ADDR <<< "$next_arg"
            for t in "${ADDR[@]}"; do
                if [ -d "functions/$t" ] || [ -d "functions/${t//-/_}" ]; then
                    TARGETS+=("functions:${t//_/-}")
                else
                    TARGETS+=("$t")
                fi
            done
            SKIP_NEXT=true
        fi
        continue
    fi

    if [[ "$arg" =~ ^--only=(.*)$ ]]; then
        arg="${BASH_REMATCH[1]}"
    fi

    if [[ "$arg" =~ ^- ]]; then
        OTHER_ARGS+=("$arg")
        continue
    fi

    IFS=',' read -ra TOKENS <<< "$arg"
    for tok in "${TOKENS[@]}"; do
        if [ "$tok" = "hosting" ] || [ "$tok" = "functions" ] || [ "$tok" = "firestore" ] || [ "$tok" = "storage" ]; then
            TARGETS+=("$tok")
        elif [ -d "functions/$tok" ] || [ -d "functions/${tok//-/_}" ]; then
            codebase_name="${tok//_/-}"
            TARGETS+=("functions:$codebase_name")
        elif [[ "$tok" =~ ^functions: ]]; then
            TARGETS+=("$tok")
        else
            OTHER_ARGS+=("$tok")
        fi
    done
done

FIREBASE_DEPLOY_ARGS=()
if [ ${#TARGETS[@]} -gt 0 ]; then
    TARGETS_JOINED=$(IFS=,; echo "${TARGETS[*]}")
    FIREBASE_DEPLOY_ARGS+=(--only "$TARGETS_JOINED")
fi
for o in "${OTHER_ARGS[@]}"; do
    FIREBASE_DEPLOY_ARGS+=("$o")
done

# Sync Identity Platform authorizedDomains (NEVER include localhost/127.0.0.1 in production!)
ACCESS_TOKEN=$(gcloud auth print-access-token 2>/dev/null || true)
if [ -n "$ACCESS_TOKEN" ] && [ -f "$ACTIVE_ENV_FILE" ]; then
    CUSTOM_DOMAINS_RAW=$(grep -E "^VITE_CUSTOM_DOMAINS=" "$ACTIVE_ENV_FILE" 2>/dev/null | cut -d'=' -f2- | tr -d '\r"' || true)
    if [ -n "$CUSTOM_DOMAINS_RAW" ]; then
        AUTH_DOMAINS_JSON=$(node -e '
          const project = process.argv[1];
          const isDev = process.argv[2] === "true";
          const extra = (process.argv[3] || "").split(",").map(s => s.trim()).filter(Boolean);
          const base = isDev
            ? ["localhost", "127.0.0.1", `${project}.firebaseapp.com`, `${project}.web.app`]
            : [`${project}.firebaseapp.com`, `${project}.web.app`];
          const list = [...new Set([...base, ...extra])];
          console.log(JSON.stringify({ authorizedDomains: list }));
        ' "$TARGET_PROJECT" "$IS_DEV_PROJECT" "$CUSTOM_DOMAINS_RAW")
        curl -fsS -X PATCH \
            -H "Authorization: Bearer $ACCESS_TOKEN" \
            -H "X-Goog-User-Project: $TARGET_PROJECT" \
            -H "Content-Type: application/json" \
            "https://identitytoolkit.googleapis.com/admin/v2/projects/$TARGET_PROJECT/config?updateMask=authorizedDomains" \
            -d "$AUTH_DOMAINS_JSON" >/dev/null
    fi
fi

ONLY_HOSTING=false
if [ "${#TARGETS[@]}" -eq 1 ] && [ "${TARGETS[0]}" = "hosting" ]; then
    ONLY_HOSTING=true
fi

if [ "$ONLY_HOSTING" = false ]; then
    echo "Ensuring required AI & Firebase APIs are enabled on $TARGET_PROJECT..."
    gcloud services enable \
        firebasevertexai.googleapis.com \
        generativelanguage.googleapis.com \
        aiplatform.googleapis.com \
        firebaseappcheck.googleapis.com \
        firebaseml.googleapis.com \
        recaptchaenterprise.googleapis.com \
        --project="$TARGET_PROJECT" --quiet

    # Enforce App Check on Firebase AI Logic (never set to unenforced!)
    echo "Ensuring App Check enforcement for Firebase AI Logic on $TARGET_PROJECT..."
    firebase experiments:enable appcheckadmin >/dev/null 2>&1 || true
    firebase appcheck:services:set ailogic enforced --project="$TARGET_PROJECT" --force

    echo "Ensuring Storage service agent can evaluate cross-service Firestore rules on $TARGET_PROJECT..."
    if grep -qE "firestore\.(get|exists)" storage.rules 2>/dev/null; then
        PROJECT_NUMBER=$(gcloud projects describe "$TARGET_PROJECT" --format="value(projectNumber)")
        STORAGE_RULES_SA="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-firebasestorage.iam.gserviceaccount.com"
        HAS_CROSS_SERVICE_ROLE=$(gcloud projects get-iam-policy "$TARGET_PROJECT" \
            --flatten="bindings[].members" \
            --filter="bindings.role=roles/firebaserules.firestoreServiceAgent AND bindings.members=${STORAGE_RULES_SA}" \
            --format="value(bindings.role)" 2>/dev/null || true)
        if [ -z "$HAS_CROSS_SERVICE_ROLE" ]; then
            echo "Granting roles/firebaserules.firestoreServiceAgent to ${STORAGE_RULES_SA}..."
            gcloud projects add-iam-policy-binding "$TARGET_PROJECT" \
                --member="$STORAGE_RULES_SA" \
                --role="roles/firebaserules.firestoreServiceAgent" \
                --condition=None \
                --quiet >/dev/null
        fi
    fi

    # Fail closed: abort deployment if Firestore or Storage security rules fail!
    echo "Deploying Storage and Firestore security rules (fail-closed)..."
    FUNCTIONS_DISCOVERY_TIMEOUT=30 firebase deploy --project="$TARGET_PROJECT" --only storage,firestore --force

    # Apply origin-allowlisted Storage CORS policy
    echo "Applying origin-allowlisted cors.json to Cloud Storage bucket..."
    gcloud storage buckets update "gs://${TARGET_PROJECT}.firebasestorage.app" --cors-file=cors.json --project="$TARGET_PROJECT" --quiet

    # Never seed demo accounts during production deployments
    if [ "$IS_DEV_PROJECT" = "true" ]; then
        echo "Synchronizing system prompts & initial dev seed data on $TARGET_PROJECT..."
        node admin/scripts/seed_initial_data.mjs "$TARGET_PROJECT"
    fi

    echo "Ensuring function upload environment is ready..."
    FUNCTIONS_DISCOVERY_TIMEOUT=30 firebase deploy --project="$TARGET_PROJECT" --only functions:attendance --force
fi

echo "Deploying to Firebase (Functions & Hosting)..."
if ! FUNCTIONS_DISCOVERY_TIMEOUT=30 firebase deploy --project="$TARGET_PROJECT" --force "${FIREBASE_DEPLOY_ARGS[@]}"; then
    echo "Retrying deployment to finalize functions rollout..."
    sleep 5
    FAILED_FNS=$(gcloud functions list --project="$TARGET_PROJECT" --filter="state:FAILED" --format="value(name)" 2>/dev/null || true)
    for fn in $FAILED_FNS; do
        echo "Removing transient failed function $fn..."
        gcloud functions delete "$fn" --region=asia-east2 --gen2 --project="$TARGET_PROJECT" --quiet
    done
    FUNCTIONS_DISCOVERY_TIMEOUT=30 firebase deploy --project="$TARGET_PROJECT" --force "${FIREBASE_DEPLOY_ARGS[@]}"
fi

echo "Deployment successful to $TARGET_PROJECT!"
