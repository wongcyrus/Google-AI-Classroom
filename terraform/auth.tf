# Configure Identity Platform Auth (Email/Password sign-in controlled via variable, defaulting to disabled)
resource "google_identity_platform_config" "auth" {
  provider = google-beta
  project  = var.project_id

  sign_in {
    allow_duplicate_emails = false

    email {
      enabled           = var.enable_email_password_signin
      password_required = true
    }
  }

  client {
    permissions {
      disabled_user_signup   = var.disable_self_signup
      disabled_user_deletion = var.disable_user_deletion
    }
  }

  authorized_domains = distinct(concat(
    [
      "${var.project_id}.firebaseapp.com",
      "${var.project_id}.web.app"
    ],
    var.custom_domains,
    local.is_dev_project ? ["localhost", "127.0.0.1"] : []
  ))

  monitoring {
    request_logging {
      enabled = true
    }
  }

  depends_on = [
    google_project_service.apis,
    google_firebase_project.default
  ]

  lifecycle {
    ignore_changes = [
      blocking_functions,
      multi_tenant
    ]
  }
}
