# Create Firebase Web App registration
resource "google_firebase_web_app" "default" {
  provider     = google-beta
  project      = var.project_id
  display_name = var.web_app_name

  depends_on = [
    google_firebase_project.default,
    google_project_service.apis
  ]
}

data "google_firebase_web_app_config" "default" {
  provider   = google-beta
  project    = var.project_id
  web_app_id = google_firebase_web_app.default.app_id
}

# Configure App Check enforcement for Firebase AI Logic (enforced to prevent service abuse)
resource "google_firebase_app_check_service_config" "ailogic" {
  provider         = google-beta
  project          = var.project_id
  service_id       = "firebaseml.googleapis.com"
  enforcement_mode = "ENFORCED"

  depends_on = [
    google_firebase_project.default,
    google_project_service.apis
  ]
}

# App Check enforcement for core Firebase services (defaults to Firestore and Storage)
resource "google_firebase_app_check_service_config" "additional_services" {
  for_each         = var.enforce_app_check_services
  provider         = google-beta
  project          = var.project_id
  service_id       = each.value
  enforcement_mode = "ENFORCED"

  depends_on = [
    google_firebase_project.default,
    google_project_service.apis
  ]
}

# Create reCAPTCHA Enterprise Key for Firebase App Check (strictly scoped to authorized domains)
resource "google_recaptcha_enterprise_key" "web_app_check" {
  provider     = google-beta
  project      = var.project_id
  display_name = "${var.project_id}-web-appcheck"

  web_settings {
    integration_type  = "SCORE"
    allow_all_domains = false
    allowed_domains = distinct(concat(
      [
        "${var.project_id}.web.app",
        "${var.project_id}.firebaseapp.com"
      ],
      var.custom_domains,
      local.is_dev_project ? ["localhost", "127.0.0.1"] : []
    ))
  }

  depends_on = [
    google_project_service.apis
  ]
}

# Bind reCAPTCHA Enterprise Key to Firebase App Check Web App
resource "google_firebase_app_check_recaptcha_enterprise_config" "default" {
  provider = google-beta
  project  = var.project_id
  app_id   = google_firebase_web_app.default.app_id
  site_key = google_recaptcha_enterprise_key.web_app_check.name

  depends_on = [
    google_firebase_web_app.default,
    google_recaptcha_enterprise_key.web_app_check
  ]
}

locals {
  # Explicitly driven by var.environment (NEVER inferred from project_id substring like regex("dev", ...))
  is_dev_project       = var.environment == "development"
  env_student_domains  = var.student_email_domains
  env_enable_app_check = "true"
  target_env_files = local.is_dev_project ? toset([
    "${path.module}/../web-app/.env",
    "${path.module}/../web-app/.env.development"
    ]) : toset([
    "${path.module}/../web-app/.env.prod",
    "${path.module}/../web-app/.env.production"
  ])
}

# Automatically generate environment files for web-app based on target environment
# Note: functions/config.js is version-controlled as the single source of truth and is NOT overwritten by Terraform.
resource "local_file" "web_app_env" {
  for_each = local.target_env_files
  filename = each.value
  content  = <<-EOT
VITE_API_KEY=${data.google_firebase_web_app_config.default.api_key}
VITE_AUTH_DOMAIN=${var.project_id}.firebaseapp.com
VITE_PROJECT_ID=${var.project_id}
VITE_STORAGE_BUCKET=${var.project_id}.firebasestorage.app
VITE_MESSAGING_SENDER_ID=${data.google_project.current.number}
VITE_APP_ID=${data.google_firebase_web_app_config.default.web_app_id}
VITE_REGION=${var.region}
VITE_RECAPTCHA_SITE_KEY=${google_recaptcha_enterprise_key.web_app_check.name}
VITE_FIREBASE_RECAPTCHA_SITE_KEY=${google_recaptcha_enterprise_key.web_app_check.name}
VITE_ENABLE_APP_CHECK=${local.env_enable_app_check}
VITE_FIREBASE_API_KEY=${data.google_firebase_web_app_config.default.api_key}
VITE_FIREBASE_AUTH_DOMAIN=${var.project_id}.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=${var.project_id}
VITE_FIREBASE_STORAGE_BUCKET=${var.project_id}.firebasestorage.app
VITE_FIREBASE_MESSAGING_SENDER_ID=${data.google_project.current.number}
VITE_FIREBASE_APP_ID=${data.google_firebase_web_app_config.default.web_app_id}
VITE_FIREBASE_REGION=${var.region}
VITE_USE_FIREBASE_EMULATOR=false
VITE_STUDENT_DOMAINS=${local.env_student_domains}
VITE_TEACHER_DOMAINS=${var.teacher_email_domains}
VITE_STUDENT_USERNAME_REGEX=${var.student_username_regex}
VITE_TEACHER_USERNAME_REGEX=${var.teacher_username_regex}
VITE_DEFAULT_TO_STUDENT=${var.default_to_student}
VITE_DISABLE_SELF_SIGNUP=${var.disable_self_signup}
VITE_CUSTOM_DOMAINS=${join(",", var.custom_domains)}
VITE_FIREBASE_AI_BACKEND=vertex
VITE_VERTEX_AI_LOCATION=global
VITE_GOOGLE_CLIENT_ID=${var.google_client_id}
EOT
}

# Generate cors.json for Storage (strictly restricted to authorized origins, never wildcard '*')
resource "local_file" "storage_cors" {
  filename = "${path.module}/../cors.json"
  content = jsonencode([
    {
      origin = distinct(concat(
        [
          "https://${var.project_id}.web.app",
          "https://${var.project_id}.firebaseapp.com"
        ],
        [for d in var.custom_domains : "https://${d}"],
        local.is_dev_project ? [
          "http://localhost:5173",
          "http://localhost:3000",
          "http://127.0.0.1:5173"
        ] : []
      ))
      method         = ["GET", "POST", "PUT", "DELETE", "HEAD"]
      maxAgeSeconds  = 3600
      responseHeader = ["Content-Type", "Authorization", "x-goog-resumable", "x-goog-meta-*"]
    }
  ])
}
