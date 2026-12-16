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

# Configure App Check enforcement for Firebase AI Logic (enforced to prevent service deactivation)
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

# Optional App Check enforcement for additional Firebase services (e.g. firestore.googleapis.com, firebasestorage.googleapis.com)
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
  is_dev_project       = var.project_id == "it114115-dev-2026" || can(regex("dev", var.project_id))
  env_student_domains  = local.is_dev_project ? "stu.vtc.edu.hk,gmail.com" : "stu.vtc.edu.hk"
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
VITE_FIREBASE_AI_BACKEND=vertex
VITE_VERTEX_AI_LOCATION=global
VITE_GOOGLE_CLIENT_ID=${var.google_client_id}
EOT
}

# Automatically generate config.js for all Cloud Functions packages
resource "local_file" "functions_configs" {
  for_each = toset([
    "${path.module}/../functions",
    "${path.module}/../functions/ai_flows",
    "${path.module}/../functions/attendance",
    "${path.module}/../functions/auth_triggers",
    "${path.module}/../functions/media_processing",
    "${path.module}/../functions/property_processing",
    "${path.module}/../functions/scheduled_tasks",
    "${path.module}/../functions/storage_triggers"
  ])
  filename = "${each.value}/config.js"
  content  = <<-EOT
// Centralized configuration for Cloud Functions
export const FUNCTION_REGION = process.env.FUNCTION_REGION || process.env.FIREBASE_REGION || '${var.region}';

// CORS origins for callable functions (true reflects request origin dynamically, authenticated via request.auth)
export const CORS_ORIGINS = true;

// Genkit AI Model parameters
export const AI_MODEL = 'gemini-3.5-flash-lite';
export const AI_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';
export const DEFAULT_LECTURE_AI_MODEL = 'gemini-3.8-flash';
export const SUPPORTED_LECTURE_AI_MODELS = ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'];
export const VERTEX_AI_LOCATION = 'global';
export const AI_TEMPERATURE = 0;
export const AI_TOP_P = 0.1;

// Job-specific configurations
export const ZIP_COMPRESSION_LEVEL = 9;
export const VIDEO_FRAME_RATE = 1;

// Storage related constants
export const MAX_SCREENSHOT_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB
export const DEFAULT_CLASS_QUOTA_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB

// Institutional domain configuration for multi-school deployment
export const TEACHER_EMAIL_DOMAINS = (process.env.TEACHER_EMAIL_DOMAINS || 'vtc.edu.hk')
  .split(',')
  .map(d => d.trim().toLowerCase().replace(/^@/, ''))
  .filter(Boolean);

export const STUDENT_EMAIL_DOMAINS = (process.env.STUDENT_EMAIL_DOMAINS || 'stu.vtc.edu.hk')
  .split(',')
  .map(d => d.trim().toLowerCase().replace(/^@/, ''))
  .filter(Boolean);

// Optional username regex patterns for same-domain or fine-grained disambiguation
export const STUDENT_USERNAME_REGEX = process.env.STUDENT_USERNAME_REGEX ? new RegExp(process.env.STUDENT_USERNAME_REGEX, 'i') : null;
export const TEACHER_USERNAME_REGEX = process.env.TEACHER_USERNAME_REGEX ? new RegExp(process.env.TEACHER_USERNAME_REGEX, 'i') : null;

// Default fallback to student for ambiguous / same-domain signups
export const DEFAULT_TO_STUDENT = process.env.DEFAULT_TO_STUDENT !== 'false';

// Whitelist of accounts permitted to share physical smartphone passkeys across roles (configure via env var if needed)
export const PASSKEY_DEVICE_SHARING_WHITELIST = (process.env.PASSKEY_DEVICE_SHARING_WHITELIST || '')
  .split(',')
  .map(d => d.trim().toLowerCase())
  .filter(Boolean);

export function isPasskeySharingWhitelisted(email) {
  if (!email || typeof email !== 'string') return false;
  return PASSKEY_DEVICE_SHARING_WHITELIST.includes(email.trim().toLowerCase());
}

/**
 * Derives user role ('teacher' | 'student' | null) from an email address based on configured domains and username patterns.
 * @param {string} email
 * @returns {'teacher' | 'student' | null}
 */
export function deriveUserRole(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return null;
  const cleanEmail = email.trim().toLowerCase();
  const atIndex = cleanEmail.lastIndexOf('@');
  const username = cleanEmail.substring(0, atIndex);
  const domain = cleanEmail.substring(atIndex + 1);

  if (!username || !domain) return null;

  const matchesTarget = (targetDomain) => targetDomain === '*' || domain === targetDomain || domain.endsWith('.' + targetDomain);

  const isStudentDomain = STUDENT_EMAIL_DOMAINS.some(matchesTarget);
  const isTeacherDomain = TEACHER_EMAIL_DOMAINS.some(matchesTarget);

  if (!isStudentDomain && !isTeacherDomain) {
    return null;
  }

  const exactStudentDomain = STUDENT_EMAIL_DOMAINS.some(d => d === '*' || domain === d);
  const exactTeacherDomain = TEACHER_EMAIL_DOMAINS.some(d => d === '*' || domain === d);

  // 1. Username Regex check takes precedence ONLY within matching domain boundaries
  if (isStudentDomain && STUDENT_USERNAME_REGEX && STUDENT_USERNAME_REGEX.test(username)) {
    return 'student';
  }
  if (isTeacherDomain && (!isStudentDomain || exactTeacherDomain) && TEACHER_USERNAME_REGEX && TEACHER_USERNAME_REGEX.test(username)) {
    return 'teacher';
  }

  // 2. Check for same-domain or wildcard overlap
  const isSameDomain = exactStudentDomain && exactTeacherDomain;

  if (isSameDomain) {
    return DEFAULT_TO_STUDENT ? 'student' : null;
  }

  // 3. Subdomain hierarchy (student subdomains win over parent teacher domains, e.g. stu.vtc.edu.hk vs vtc.edu.hk)
  if (isStudentDomain) {
    return 'student';
  }
  if (isTeacherDomain) {
    return 'teacher';
  }

  return DEFAULT_TO_STUDENT ? 'student' : null;
}

export function getAllowedEmailDomainsDescription() {
  const allDomains = [...STUDENT_EMAIL_DOMAINS, ...TEACHER_EMAIL_DOMAINS].map(d => d === '*' ? '* (any domain)' : '@' + d);
  return [...new Set(allDomains)].join(' or ');
}
EOT
}

# Automatically generate cors.json for Storage (restricted to authorized origins)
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
