# Enable GCP Cloud Audit Logs (ADMIN_READ, DATA_READ, DATA_WRITE) for critical data & auth planes
resource "google_project_iam_audit_config" "data_access" {
  for_each = var.enable_data_access_audit_logs ? var.audit_log_services : toset([])

  project = var.project_id
  service = each.value

  audit_log_config {
    log_type         = "ADMIN_READ"
    exempted_members = length(var.audit_log_exempted_members) > 0 ? var.audit_log_exempted_members : null
  }

  audit_log_config {
    log_type         = "DATA_READ"
    exempted_members = length(var.audit_log_exempted_members) > 0 ? var.audit_log_exempted_members : null
  }

  audit_log_config {
    log_type         = "DATA_WRITE"
    exempted_members = length(var.audit_log_exempted_members) > 0 ? var.audit_log_exempted_members : null
  }

  depends_on = [google_project_service.apis]
}

# Extend _Default Cloud Logging bucket retention (default 90 days instead of 30)
resource "google_logging_project_bucket_config" "default_retention" {
  project        = var.project_id
  location       = "global"
  bucket_id      = "_Default"
  retention_days = var.default_log_retention_days

  depends_on = [google_project_service.apis]
}
