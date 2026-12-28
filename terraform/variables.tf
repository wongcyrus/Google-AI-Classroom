variable "project_id" {
  type        = string
  description = "The Google Cloud / Firebase Project ID (must be supplied explicitly via tfvars/CLI)"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id must be a valid 6-30 character lowercase GCP project ID."
  }
}

variable "environment" {
  type        = string
  description = "Deployment environment tier: production (default), staging, or development. Never inferred from project_id substring."
  default     = "production"

  validation {
    condition     = contains(["production", "staging", "development"], var.environment)
    error_message = "environment must be one of: production, staging, development."
  }
}

variable "project_name" {
  type        = string
  description = "Display name for the project (max 30 characters)"
  default     = "Classroom Assistant"
}

variable "create_project" {
  type        = bool
  description = "Whether to create a new GCP project from scratch in Terraform"
  default     = true
}

variable "billing_account" {
  type        = string
  description = "Google Cloud Billing Account ID (must be supplied explicitly when create_project = true; never hardcoded)"
  default     = ""
}

variable "region" {
  type        = string
  description = "Primary region for Firestore, Functions, and Storage"
  default     = "asia-east2"
}

variable "web_app_name" {
  type        = string
  description = "Display name for the Firebase Web App"
  default     = "CDCA Web App"
}

variable "student_email_domains" {
  type        = string
  description = "Comma-separated institutional student email domains for web-app .env (explicitly configured; never auto-adds gmail.com)"
  default     = ""
}

variable "teacher_email_domains" {
  type        = string
  description = "Comma-separated institutional teacher email domains for web-app .env"
  default     = ""
}

variable "student_username_regex" {
  type        = string
  description = "Optional username regex for student disambiguation in shared-domain setups"
  default     = ""
}

variable "teacher_username_regex" {
  type        = string
  description = "Optional username regex for teacher disambiguation in shared-domain setups"
  default     = ""
}

variable "default_to_student" {
  type        = bool
  description = "When teachers and students share the same email domain, default open signups strictly to student role (teachers promoted via admin script)"
  default     = false
}

variable "google_client_id" {
  type        = string
  description = "Google OAuth 2.0 Web Client ID for Google Drive integration"
  default     = ""
}

variable "custom_domains" {
  type        = list(string)
  description = "Optional list of custom domains to authorize in Identity Platform (set via terraform.tfvars)"
  default     = []
}

variable "smtp_user" {
  type        = string
  description = "SMTP sender username (supply explicitly via tfvars)"
  default     = ""
}

variable "smtp_host" {
  type        = string
  description = "SMTP server hostname"
  default     = "smtp.gmail.com"
}

variable "smtp_port" {
  type        = number
  description = "SMTP server port (e.g. 465 for SSL, 587 for TLS)"
  default     = 465
}

variable "enable_data_access_audit_logs" {
  type        = bool
  description = "Enable GCP Data Access Audit Logs (ADMIN_READ, DATA_READ, DATA_WRITE) for configured services"
  default     = true
}

variable "audit_log_services" {
  type        = set(string)
  description = "GCP services for which Data Access Audit Logs are enabled (GCP configures Cloud Firestore audit logging under datastore.googleapis.com)"
  default = [
    "datastore.googleapis.com",
    "storage.googleapis.com",
    "identitytoolkit.googleapis.com"
  ]
}

variable "audit_log_exempted_members" {
  type        = set(string)
  description = "Optional IAM members exempted from Data Access logging to control log volume/cost"
  default     = []
}

variable "default_log_retention_days" {
  type        = number
  description = "Retention period in days for the _Default Cloud Logging bucket"
  default     = 90

  validation {
    condition     = var.default_log_retention_days >= 1 && var.default_log_retention_days <= 3650
    error_message = "default_log_retention_days must be between 1 and 3650 days."
  }
}

variable "enable_email_password_signin" {
  type        = bool
  description = "Whether to enable Identity Platform email/password sign-in (defaults to false for hardened deployments)"
  default     = false
}

variable "disable_self_signup" {
  type        = bool
  description = "When true (fail-closed default), blocks all client-side account self-registration at Google Identity Platform edge and in beforeusercreated; accounts must be provisioned via Admin SDK"
  default     = true
}

variable "disable_user_deletion" {
  type        = bool
  description = "When true (fail-closed default), prevents end users from deleting their own Auth accounts via client APIs"
  default     = true
}

variable "enforce_app_check_services" {
  type        = set(string)
  description = "Firebase/GCP service IDs to enforce Firebase App Check on (fail-closed default enforces Firestore & Storage)"
  default = [
    "firestore.googleapis.com",
    "firebasestorage.googleapis.com"
  ]
}
