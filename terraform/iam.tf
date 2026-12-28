# Generate Service Identities
resource "google_project_service_identity" "eventarc" {
  provider = google-beta
  project  = var.project_id
  service  = "eventarc.googleapis.com"

  depends_on = [google_project_service.apis]
}

resource "google_project_service_identity" "pubsub" {
  provider = google-beta
  project  = var.project_id
  service  = "pubsub.googleapis.com"

  depends_on = [google_project_service.apis]
}

data "google_storage_project_service_account" "gcs_account" {
  project    = var.project_id
  depends_on = [google_project_service.apis]
}

# Eventarc service agent role
resource "google_project_iam_member" "eventarc_service_agent" {
  project = var.project_id
  role    = "roles/eventarc.serviceAgent"
  member  = "serviceAccount:${google_project_service_identity.eventarc.email}"
}

# Eventarc event receiver role for compute engine default service account
resource "google_project_iam_member" "compute_event_receiver" {
  project = var.project_id
  role    = "roles/eventarc.eventReceiver"
  member  = "serviceAccount:${data.google_project.current.number}-compute@developer.gserviceaccount.com"
}

# Cloud Run invoker role for compute engine default service account
resource "google_project_iam_member" "compute_run_invoker" {
  project = var.project_id
  role    = "roles/run.invoker"
  member  = "serviceAccount:${data.google_project.current.number}-compute@developer.gserviceaccount.com"
}

# Self-scoped Service Account Token Creator role on the Compute SA itself
# (Allows signing V4 URLs and custom tokens without project-wide impersonation of all SAs)
resource "google_service_account_iam_member" "compute_token_creator_self" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${data.google_project.current.number}-compute@developer.gserviceaccount.com"
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${data.google_project.current.number}-compute@developer.gserviceaccount.com"

  depends_on = [google_project_service.apis]
}

# Cloud Tasks Enqueuer role for compute engine default service account
# Required for Cloud Functions Gen 2 to enqueue tasks to Cloud Tasks queues
resource "google_project_iam_member" "compute_cloudtasks_enqueuer" {
  project = var.project_id
  role    = "roles/cloudtasks.enqueuer"
  member  = "serviceAccount:${data.google_project.current.number}-compute@developer.gserviceaccount.com"
}

# PubSub publisher role for GCS service account
resource "google_project_iam_member" "gcs_pubsub_publisher" {
  project = var.project_id
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${data.google_storage_project_service_account.gcs_account.email_address}"
}

# Self-scoped Service Account Token Creator for PubSub service account (Eventarc OIDC push)
resource "google_service_account_iam_member" "pubsub_token_creator_compute" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${data.google_project.current.number}-compute@developer.gserviceaccount.com"
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_project_service_identity.pubsub.email}"

  depends_on = [
    google_project_service.apis,
    google_project_service_identity.pubsub
  ]
}

# Vertex AI Service Agent for Cloud Storage media access
resource "google_project_service_identity" "aiplatform" {
  provider = google-beta
  project  = var.project_id
  service  = "aiplatform.googleapis.com"

  depends_on = [google_project_service.apis]
}

# Strictly bucket-scoped storage viewer for Vertex AI (media bucket ONLY — excludes gcf-v2-sources-* staging buckets)
resource "google_storage_bucket_iam_member" "aiplatform_media_bucket_viewer" {
  bucket = "${var.project_id}.firebasestorage.app"
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_project_service_identity.aiplatform.email}"

  depends_on = [
    null_resource.init_firebase_storage_default_bucket,
    google_project_service_identity.aiplatform
  ]
}

# Warm up Vertex AI regional service agents to guarantee immediate readiness on Day 0
resource "null_resource" "warmup_vertex_ai_service_agents" {
  provisioner "local-exec" {
    command = <<-EOT
      set -euo pipefail
      TOKEN=$(gcloud auth print-access-token)
      curl -s -X POST "https://${var.region}-aiplatform.googleapis.com/v1/projects/${var.project_id}/locations/${var.region}/endpoints" \
        -H "Authorization: Bearer $TOKEN" \
        -H "Content-Type: application/json" \
        -d '' >/dev/null
      curl -s -X POST "https://us-central1-aiplatform.googleapis.com/v1/projects/${var.project_id}/locations/us-central1/endpoints" \
        -H "Authorization: Bearer $TOKEN" \
        -H "Content-Type: application/json" \
        -d '' >/dev/null
    EOT
  }

  depends_on = [
    google_project_service_identity.aiplatform,
    google_storage_bucket_iam_member.aiplatform_media_bucket_viewer
  ]
}
