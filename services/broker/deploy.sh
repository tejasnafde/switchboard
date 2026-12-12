#!/usr/bin/env bash
# Deploy the Switchboard web broker to Cloud Run (teejayproject / asia-south1).
# DO NOT RUN AUTOMATICALLY - intended to be run by the hub/owner after creating
# the Secret Manager secret `switchboard-broker-config` and runtime SA.
#
# Rules from INFRA.md:
# - Always pass --configuration=personal and --project=teejayproject
# - Always label with app=switchboard for cost attribution
# - Mount secrets via --set-secrets (never plaintext env vars)
# - Scale to zero (--min-instances=0), stateless across instances (Firestore)
# - Health check at /health (never /healthz)

set -euo pipefail

GCLOUD="${GCLOUD:-/opt/homebrew/share/google-cloud-sdk/bin/gcloud}"
PROJECT="teejayproject"
REGION="asia-south1"
SERVICE="switchboard-broker"
RUNTIME_SA="switchboard-broker@${PROJECT}.iam.gserviceaccount.com"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

"$GCLOUD" --configuration=personal run deploy "$SERVICE" \
  --project="$PROJECT" \
  --region="$REGION" \
  --source="$SCRIPT_DIR" \
  --service-account="$RUNTIME_SA" \
  --allow-unauthenticated \
  --min-instances=0 \
  --max-instances=4 \
  --cpu=1 \
  --memory=256Mi \
  --timeout=60 \
  --labels="app=switchboard" \
  --set-env-vars="PUBLIC_ORIGIN=https://web.switchboard.tn07.dev,FIRESTORE_PROJECT_ID=${PROJECT},FIRESTORE_DATABASE_ID=(default)" \
  --set-secrets="SWITCHBOARD_BROKER_CONFIG=switchboard-broker-config:latest"
