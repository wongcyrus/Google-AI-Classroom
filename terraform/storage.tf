# Initialize default Firebase Storage bucket via Firebase Storage API (fails on unexpected errors; tolerates 409 Already Exists)
resource "null_resource" "init_firebase_storage_default_bucket" {
  provisioner "local-exec" {
    command = <<-EOT
      set -euo pipefail
      HTTP_CODE=$(curl -s -o /tmp/tf_default_bucket_resp.json -w "%%{http_code}" -X POST \
        "https://firebasestorage.googleapis.com/v1beta/projects/${var.project_id}/defaultBucket" \
        -H "Authorization: Bearer $(gcloud auth print-access-token)" \
        -H "Content-Type: application/json" \
        -d '{"location": "${var.region}"}')
      if [ "$HTTP_CODE" != "200" ] && [ "$HTTP_CODE" != "201" ] && [ "$HTTP_CODE" != "409" ]; then
        echo "Failed to initialize default Firebase Storage bucket (HTTP $HTTP_CODE):" >&2
        cat /tmp/tf_default_bucket_resp.json >&2
        exit 1
      fi
    EOT
  }

  depends_on = [
    google_project_service.apis,
    google_firebase_project.default
  ]
}

# Configure CORS, Uniform Bucket-Level Access, and Public Access Prevention on the default Firebase Storage bucket
resource "null_resource" "configure_firebase_storage_cors" {
  triggers = {
    cors_hash  = local_file.storage_cors.content_sha256
    project_id = var.project_id
  }

  provisioner "local-exec" {
    command = <<-EOT
      set -euo pipefail
      CORS_JSON=$(cat "${local_file.storage_cors.filename}")
      curl -s -f -X PATCH "https://storage.googleapis.com/storage/v1/b/${var.project_id}.firebasestorage.app" \
        -H "Authorization: Bearer $(gcloud auth print-access-token)" \
        -H "Content-Type: application/json" \
        -d "{\"cors\": $CORS_JSON, \"iamConfiguration\": {\"uniformBucketLevelAccess\": {\"enabled\": true}, \"publicAccessPrevention\": \"enforced\"}}" >/dev/null
    EOT
  }

  depends_on = [
    null_resource.init_firebase_storage_default_bucket,
    local_file.storage_cors
  ]
}

# Pre-create Cloud Functions v2 source staging bucket in regional location (private, uniform access)
resource "google_storage_bucket" "gcf_v2_sources" {
  name                        = "gcf-v2-sources-${data.google_project.current.number}-${var.region}"
  project                     = var.project_id
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  lifecycle {
    ignore_changes = [labels]
  }

  depends_on = [
    google_project_service.apis,
    google_firebase_project.default
  ]
}
