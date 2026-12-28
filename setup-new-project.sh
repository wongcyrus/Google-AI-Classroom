#!/bin/bash
set -euo pipefail

# ==============================================================================
# 100% Terraform Infrastructure Provisioning & Firebase App Deployment
# Hardened: Requires explicit PROJECT_ID and BILLING_ACCOUNT (no hardcoded fallback).
# ==============================================================================

if [ $# -lt 2 ] || [ -z "${1:-}" ] || [ -z "${2:-}" ]; then
    echo "❌ Error: Both PROJECT_ID and BILLING_ACCOUNT_ID are required."
    echo "Usage: ./setup-new-project.sh <PROJECT_ID> <BILLING_ACCOUNT_ID> [--seed-dev]"
    exit 1
fi

PROJECT_ID="$1"
BILLING_ACCOUNT="$2"
SEED_DEV="${3:-}"

if ! [[ "$PROJECT_ID" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]]; then
    echo "❌ Error: Invalid GCP project ID format: '$PROJECT_ID'"
    exit 1
fi

echo "=========================================================="
echo "📦 Step 1: Provisioning Infrastructure for $PROJECT_ID (Terraform)"
echo "=========================================================="

cd terraform

terraform init -reconfigure

terraform apply \
    -state="${PROJECT_ID}.tfstate" \
    -var="project_id=$PROJECT_ID" \
    -var="billing_account=$BILLING_ACCOUNT" \
    -var="create_project=true"

cd ..

echo "=========================================================="
echo "🚀 Step 2: Deploying Multi-Codebase Functions & Hosting"
echo "=========================================================="

firebase use --add "$PROJECT_ID" --alias default || firebase use "$PROJECT_ID"

./deploy.sh --project "$PROJECT_ID"

if [ "$SEED_DEV" = "--seed-dev" ]; then
    echo "=========================================================="
    echo "🌱 Step 3: Seeding Initial Dev Data & Prompts"
    echo "=========================================================="
    node admin/scripts/seed_initial_data.mjs "$PROJECT_ID"
fi

echo "=========================================================="
echo "🎉 Setup and Deployment Completed Successfully!"
echo "🌐 Live App: https://$PROJECT_ID.web.app"
echo "⚙️ Console:  https://console.firebase.google.com/project/$PROJECT_ID/overview"
echo "=========================================================="
