# Auth Module Variables
# Requirements: 1.5, 4.1

variable "user_pool_name" {
  type        = string
  description = "Cognito User Pool name"
}

variable "environment" {
  type        = string
  description = "Environment identifier (dev, prd)"
  validation {
    condition     = contains(["dev", "prd"], var.environment)
    error_message = "Environment must be 'dev' or 'prd'"
  }
}

variable "mfa_configuration" {
  type        = string
  default     = "OPTIONAL"
  description = "MFA configuration (OFF, OPTIONAL, ON)"
  validation {
    condition     = contains(["OFF", "OPTIONAL", "ON"], var.mfa_configuration)
    error_message = "MFA configuration must be 'OFF', 'OPTIONAL', or 'ON'"
  }
}

variable "password_minimum_length" {
  type        = number
  default     = 12
  description = "Minimum password length"
  validation {
    condition     = var.password_minimum_length >= 8 && var.password_minimum_length <= 99
    error_message = "Password minimum length must be between 8 and 99"
  }
}

variable "tags" {
  type        = map(string)
  default     = {}
  description = "Additional tags for resources"
}

variable "create_e2e_test_user" {
  type        = bool
  default     = false
  description = "Create a Cognito user for post-deploy E2E tests (non-production only)"
}

variable "e2e_test_user_enabled" {
  type        = bool
  default     = false
  description = "Whether the E2E test user may sign in. Defaults to false so a normal apply never re-enables a user disabled outside Terraform; changing it updates the user in place."
}

variable "e2e_sign_in_approval" {
  type        = string
  default     = null
  description = "Ordering only: a reviewed sign-in approval record (DEV) that must be written before the E2E user is updated. Its content is judged by the plan guard, not here. Null (default) changes nothing."
}

variable "e2e_test_user_email" {
  type        = string
  default     = "e2e-admin@example.com"
  description = "Email (= username) of the E2E test user. example.com is reserved and cannot receive mail, which is intended: no message is ever delivered to it."
  validation {
    condition     = can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", var.e2e_test_user_email))
    error_message = "e2e_test_user_email must be a valid email address."
  }
}

variable "enable_passkeys" {
  type        = bool
  default     = false
  description = "Enable user-verified WebAuthn on the Essentials tier; requires post-apply MFA completion."
}

variable "passkey_relying_party_id" {
  type        = string
  default     = ""
  description = "Exact admin hostname (without scheme/path), isolated for each environment."
  validation {
    condition     = !var.enable_passkeys || can(regex("^[a-z0-9][a-z0-9.-]+[a-z0-9]$", var.passkey_relying_party_id))
    error_message = "Passkeys require a valid relying-party hostname."
  }
}
