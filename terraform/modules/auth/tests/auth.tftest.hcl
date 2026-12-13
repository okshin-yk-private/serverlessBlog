# Auth Module Tests
# TDD: RED -> GREEN -> REFACTOR
# Requirements: 4.1, 4.2, 4.3, 4.4, 4.5

# Mock provider for testing without AWS credentials
mock_provider "aws" {}

# Test 1: Verify User Pool is created with email sign-in
# Requirement 4.1: Create User Pool with email-based sign-in
run "user_pool_email_signin" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = contains(aws_cognito_user_pool.main.username_attributes, "email")
    error_message = "User Pool must have email as sign-in attribute"
  }
}

# Test 2: Verify password policy - minimum length
# Requirement 4.2: Configure password policy (12+ characters)
run "password_policy_min_length" {
  command = plan

  variables {
    user_pool_name          = "test-blog-user-pool"
    environment             = "dev"
    password_minimum_length = 12
  }

  assert {
    condition     = aws_cognito_user_pool.main.password_policy[0].minimum_length == 12
    error_message = "Password policy minimum length must be 12"
  }
}

# Test 3: Verify password policy - require lowercase
# Requirement 4.2: Configure password policy (require lowercase)
run "password_policy_require_lowercase" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = aws_cognito_user_pool.main.password_policy[0].require_lowercase == true
    error_message = "Password policy must require lowercase letters"
  }
}

# Test 4: Verify password policy - require uppercase
# Requirement 4.2: Configure password policy (require uppercase)
run "password_policy_require_uppercase" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = aws_cognito_user_pool.main.password_policy[0].require_uppercase == true
    error_message = "Password policy must require uppercase letters"
  }
}

# Test 5: Verify password policy - require numbers
# Requirement 4.2: Configure password policy (require numbers)
run "password_policy_require_numbers" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = aws_cognito_user_pool.main.password_policy[0].require_numbers == true
    error_message = "Password policy must require numbers"
  }
}

# Test 6: Verify password policy - require symbols
# Requirement 4.2: Configure password policy (require symbols)
run "password_policy_require_symbols" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = aws_cognito_user_pool.main.password_policy[0].require_symbols == true
    error_message = "Password policy must require symbols"
  }
}

# Test 7: Verify MFA configuration - OPTIONAL by default
# Requirement 4.5: MFA configuration (OPTIONAL)
run "mfa_configuration_optional" {
  command = plan

  variables {
    user_pool_name    = "test-blog-user-pool"
    environment       = "dev"
    mfa_configuration = "OPTIONAL"
  }

  assert {
    condition     = aws_cognito_user_pool.main.mfa_configuration == "OPTIONAL"
    error_message = "MFA configuration must be OPTIONAL by default"
  }
}

# Test 8: Verify MFA configuration - can be set to ON
# Requirement 4.5: MFA configuration can be ON
run "mfa_configuration_on" {
  command = plan

  variables {
    user_pool_name    = "test-blog-user-pool"
    environment       = "prd"
    mfa_configuration = "ON"
  }

  assert {
    condition     = aws_cognito_user_pool.main.mfa_configuration == "ON"
    error_message = "MFA configuration must support ON setting"
  }
}

# Test 9: Verify App Client does not allow USER_PASSWORD_AUTH and disables OAuth
# Requirement 4.3: Admin sign-in uses Amplify SRP / USER_AUTH passkeys directly
# against Cognito (see #678); USER_PASSWORD_AUTH and OAuth are not used.
run "app_client_no_user_password_auth_no_oauth" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = !contains(aws_cognito_user_pool_client.main.explicit_auth_flows, "ALLOW_USER_PASSWORD_AUTH")
    error_message = "App Client must not support USER_PASSWORD_AUTH flow"
  }

  assert {
    condition     = contains(aws_cognito_user_pool_client.main.explicit_auth_flows, "ALLOW_USER_SRP_AUTH")
    error_message = "App Client must support USER_SRP_AUTH flow"
  }

  assert {
    condition     = aws_cognito_user_pool_client.main.allowed_oauth_flows_user_pool_client == false
    error_message = "App Client must not enable OAuth flows"
  }
}

# Test 10: Verify App Client is created with USER_SRP_AUTH flow
# Requirement 4.3: App Client with USER_SRP_AUTH
run "app_client_user_srp_auth" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = contains(aws_cognito_user_pool_client.main.explicit_auth_flows, "ALLOW_USER_SRP_AUTH")
    error_message = "App Client must support USER_SRP_AUTH flow"
  }
}

# Test 11: Verify App Client is created with REFRESH_TOKEN_AUTH flow
# Requirement 4.3: App Client with REFRESH_TOKEN_AUTH
run "app_client_refresh_token_auth" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = contains(aws_cognito_user_pool_client.main.explicit_auth_flows, "ALLOW_REFRESH_TOKEN_AUTH")
    error_message = "App Client must support REFRESH_TOKEN_AUTH flow"
  }
}

# Test 12: Verify email verification configuration
# Requirement 4.4: Configure email verification
run "email_verification_enabled" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = contains(aws_cognito_user_pool.main.auto_verified_attributes, "email")
    error_message = "Email must be auto-verified"
  }
}

# Test 13: Verify MFA configuration variable validation
run "mfa_configuration_validation" {
  command = plan

  variables {
    user_pool_name    = "test-blog-user-pool"
    environment       = "dev"
    mfa_configuration = "INVALID" # Invalid value - should fail
  }

  expect_failures = [
    var.mfa_configuration
  ]
}

# Test 14: Verify environment variable validation
run "environment_validation" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "staging" # Invalid environment - should fail
  }

  expect_failures = [
    var.environment
  ]
}

# Test 15: Verify password minimum length validation
run "password_min_length_validation" {
  command = plan

  variables {
    user_pool_name          = "test-blog-user-pool"
    environment             = "dev"
    password_minimum_length = 5 # Less than 8 - should fail
  }

  expect_failures = [
    var.password_minimum_length
  ]
}

# Test 16: Verify outputs are referencing correct resources
# Note: Actual values are computed after apply, so we verify the resource configuration
run "outputs_resources_exist" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  # Verify that the resources for outputs exist and are configured
  assert {
    condition     = aws_cognito_user_pool.main.name == "test-blog-user-pool"
    error_message = "User Pool resource must exist for output"
  }

  assert {
    condition     = aws_cognito_user_pool_client.main.name == "serverless-blog-admin-client"
    error_message = "User Pool Client resource must exist for output"
  }
}

# Test 17: Verify User Pool name
run "user_pool_name" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = aws_cognito_user_pool.main.name == "test-blog-user-pool"
    error_message = "User Pool name must match input variable"
  }
}

# Test 18: Verify App Client name
# Note: the App Client name is a fixed literal ("serverless-blog-admin-client"),
# not derived from var.user_pool_name - it must match the name CDK originally
# created so that the resource can be imported without replacement. See the
# comment on aws_cognito_user_pool_client.main in main.tf.
run "app_client_name" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = aws_cognito_user_pool_client.main.name == "serverless-blog-admin-client"
    error_message = "App Client name must match the CDK-imported client name"
  }
}

# Test 19: Verify self sign-up is disabled (admin-only user creation)
run "self_signup_disabled" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = aws_cognito_user_pool.main.admin_create_user_config[0].allow_admin_create_user_only == true
    error_message = "Self sign-up must be disabled (admin-only user creation)"
  }
}

# Test 20: Verify account recovery is email only
run "account_recovery_email_only" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition = anytrue([
      for rm in aws_cognito_user_pool.main.account_recovery_setting[0].recovery_mechanism :
      rm.name == "verified_email" && rm.priority == 1
    ])
    error_message = "Account recovery must use verified email with priority 1"
  }
}

# Test 21: Verify tags are applied
run "tags_applied" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
    tags = {
      Project = "serverless-blog"
      Owner   = "devops"
    }
  }

  assert {
    condition     = aws_cognito_user_pool.main.tags["Environment"] == "dev"
    error_message = "Environment tag must be applied to User Pool"
  }

  assert {
    condition     = aws_cognito_user_pool.main.tags["Project"] == "serverless-blog"
    error_message = "Custom Project tag must be applied"
  }
}

# Test 22: Verify token validity settings
run "token_validity" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  # Access token validity: 1 hour (60 minutes)
  assert {
    condition     = aws_cognito_user_pool_client.main.access_token_validity == 60
    error_message = "Access token validity must be 60 minutes (1 hour)"
  }

  # ID token validity: 1 hour (60 minutes)
  assert {
    condition     = aws_cognito_user_pool_client.main.id_token_validity == 60
    error_message = "ID token validity must be 60 minutes (1 hour)"
  }

  # Refresh token validity: 7 days, expressed in minutes because
  # token_validity_units.refresh_token = "minutes" (7 * 24 * 60 = 10080)
  assert {
    condition     = aws_cognito_user_pool_client.main.refresh_token_validity == 10080
    error_message = "Refresh token validity must be 7 days (10080 minutes)"
  }
}

# Test 23: Verify App Client does not generate secret (for frontend apps)
# Note: generate_secret is intentionally left unset in main.tf (see comment
# there) to avoid forced replacement of the CDK-imported client, whose API
# response has no secret. With the attribute unset, plan shows it as null
# rather than a computed false - assert it is not explicitly true instead.
run "app_client_no_secret" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = aws_cognito_user_pool_client.main.generate_secret != true
    error_message = "App Client must not generate secret (frontend app requirement)"
  }
}

# Test 24: Verify deletion protection for production
run "deletion_protection_prd" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "prd"
  }

  assert {
    condition     = aws_cognito_user_pool.main.deletion_protection == "ACTIVE"
    error_message = "Deletion protection must be ACTIVE for production environment"
  }
}

# Test 25: Verify deletion protection inactive for dev
run "deletion_protection_dev" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = aws_cognito_user_pool.main.deletion_protection == "INACTIVE"
    error_message = "Deletion protection should be INACTIVE for dev environment"
  }
}

# =============================================================================
# E2E Test User (Issue #520)
# =============================================================================

# Test 26: E2E テストユーザーは既定では作られない
run "e2e_user_disabled_by_default" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = length(aws_cognito_user.e2e_admin) == 0
    error_message = "E2E test user must not be created unless explicitly enabled"
  }

  assert {
    condition     = length(aws_ssm_parameter.e2e_admin_password) == 0
    error_message = "E2E credentials must not be published unless the user is created"
  }
}

# Test 27: 有効化すると恒久パスワードの検証済みユーザーが作られる
# temporary_password だと初回ログインでパスワード変更チャレンジが入り、
# email_verified でないと SRP 認証自体が通らない
run "e2e_user_created_when_enabled" {
  command = plan

  variables {
    user_pool_name       = "test-blog-user-pool"
    environment          = "dev"
    create_e2e_test_user = true
    e2e_test_user_email  = "e2e-admin@example.com"
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].username == "e2e-admin@example.com"
    error_message = "E2E test user must sign in with the configured email"
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].attributes["email_verified"] == "true"
    error_message = "E2E test user must be email-verified to authenticate via SRP"
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].temporary_password == null
    error_message = "E2E test user must have a permanent password, not a temporary one"
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].message_action == "SUPPRESS"
    error_message = "Cognito must not send an invitation mail to the unreachable test address"
  }
}

# Test 28: admin グループに所属する (カテゴリ管理などの検証に必要)
run "e2e_user_in_admin_group" {
  command = plan

  variables {
    user_pool_name       = "test-blog-user-pool"
    environment          = "dev"
    create_e2e_test_user = true
  }

  assert {
    condition     = aws_cognito_user_in_group.e2e_admin[0].group_name == aws_cognito_user_group.admin.name
    error_message = "E2E test user must belong to the admin group"
  }
}

# Test 29: 認証情報は SecureString でのみ公開される
# 平文 (String) で置くと SSM の履歴と CLI 出力に残る
run "e2e_credentials_are_encrypted" {
  command = plan

  variables {
    user_pool_name       = "test-blog-user-pool"
    environment          = "dev"
    create_e2e_test_user = true
  }

  assert {
    condition     = aws_ssm_parameter.e2e_admin_password[0].type == "SecureString"
    error_message = "E2E password parameter must be a SecureString"
  }

  assert {
    condition     = aws_ssm_parameter.e2e_admin_email[0].type == "SecureString"
    error_message = "E2E email parameter must be a SecureString"
  }

  assert {
    condition     = aws_ssm_parameter.e2e_admin_password[0].name == "/serverless-blog/dev/e2e/admin-password"
    error_message = "E2E password parameter path must match what deploy.yml reads"
  }

  assert {
    condition     = aws_ssm_parameter.e2e_admin_email[0].name == "/serverless-blog/dev/e2e/admin-email"
    error_message = "E2E email parameter path must match what deploy.yml reads"
  }
}

# Test 30: 生成パスワードは user pool の password_policy を必ず満たす
run "e2e_password_satisfies_policy" {
  command = plan

  variables {
    user_pool_name          = "test-blog-user-pool"
    environment             = "dev"
    create_e2e_test_user    = true
    password_minimum_length = 12
  }

  assert {
    condition     = random_password.e2e_admin[0].length >= aws_cognito_user_pool.main.password_policy[0].minimum_length
    error_message = "Generated password must be at least as long as the pool's minimum length"
  }

  assert {
    condition = alltrue([
      random_password.e2e_admin[0].min_lower >= 1,
      random_password.e2e_admin[0].min_upper >= 1,
      random_password.e2e_admin[0].min_numeric >= 1,
      random_password.e2e_admin[0].min_special >= 1,
    ])
    error_message = "Generated password must cover every character class the pool requires"
  }
}

# Test 31: 本番では作成できない (precondition で apply 前に止まる)
run "e2e_user_forbidden_in_prd" {
  command = plan

  variables {
    user_pool_name       = "test-blog-user-pool"
    environment          = "prd"
    create_e2e_test_user = true
  }

  expect_failures = [
    aws_cognito_user.e2e_admin,
  ]
}

run "passkey_mfa_prerequisites" {
  command = plan
  variables {
    user_pool_name           = "test-blog-user-pool"
    environment              = "prd"
    mfa_configuration        = "ON"
    enable_passkeys          = true
    passkey_relying_party_id = "boneofmyfallacy.net"
  }
  assert {
    condition     = aws_cognito_user_pool.main.user_pool_tier == "ESSENTIALS" && aws_cognito_user_pool.main.web_authn_configuration[0].user_verification == "required"
    error_message = "Passkeys need Essentials and required user verification."
  }
  assert {
    condition     = contains(aws_cognito_user_pool.main.sign_in_policy[0].allowed_first_auth_factors, "WEB_AUTHN") && contains(aws_cognito_user_pool_client.main.explicit_auth_flows, "ALLOW_USER_AUTH")
    error_message = "Passkey sign-in must be enabled on both pool and client."
  }
}

# Test 32: App Client must not leak whether a username exists
# Issue #684 item 4: prevent_user_existence_errors must be explicitly ENABLED
# so that InitiateAuth/ForgotPassword return a generic error instead of
# distinguishing "user does not exist" from "wrong password".
run "prevent_user_existence_errors_enabled" {
  command = plan

  variables {
    user_pool_name = "test-blog-user-pool"
    environment    = "dev"
  }

  assert {
    condition     = aws_cognito_user_pool_client.main.prevent_user_existence_errors == "ENABLED"
    error_message = "App Client must explicitly set prevent_user_existence_errors = ENABLED to avoid user enumeration"
  }
}

# =============================================================================
# E2E Test User sign-in state
# =============================================================================
# aws_cognito_user.enabled defaults to true in the provider and is refreshed
# from the live user, so leaving it unset lets a normal apply re-enable a user
# that was disabled outside Terraform.

# Test 33: 作成しても既定ではサインイン不可
run "e2e_user_sign_in_disabled_by_default" {
  command = plan

  variables {
    user_pool_name       = "test-blog-user-pool"
    environment          = "dev"
    create_e2e_test_user = true
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].enabled == false
    error_message = "E2E test user must stay disabled unless e2e_test_user_enabled is set explicitly"
  }
}

# Test 34: サインイン可否は変数で明示的にのみ切り替わる
run "e2e_user_sign_in_follows_variable" {
  command = plan

  variables {
    user_pool_name        = "test-blog-user-pool"
    environment           = "dev"
    create_e2e_test_user  = true
    e2e_test_user_enabled = true
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].enabled == true
    error_message = "e2e_test_user_enabled must control aws_cognito_user.enabled"
  }
}

# Test 35-36: state 上は有効な既存ユーザーを、置換せず in-place で無効化する。
# 置換・再生成が計画されると id / result が unknown になり assert が失敗する。
run "e2e_user_existing_enabled_state" {
  command = apply

  variables {
    user_pool_name        = "test-blog-user-pool"
    environment           = "dev"
    create_e2e_test_user  = true
    e2e_test_user_enabled = true
  }

  # 架空値。mock provider の乱数 id は user pool id の形式検証を通らない。
  override_resource {
    target = aws_cognito_user_pool.main
    values = { id = "ap-northeast-1_Fixture00" }
  }

  override_resource {
    target = aws_ssm_parameter.e2e_admin_password
    values = { version = 1 }
  }

  override_resource {
    target = aws_ssm_parameter.e2e_admin_email
    values = { version = 1 }
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].enabled == true
    error_message = "Fixture must start from an enabled user in state"
  }
}

run "e2e_user_disabled_in_place_without_touching_credentials" {
  command = plan

  variables {
    user_pool_name       = "test-blog-user-pool"
    environment          = "dev"
    create_e2e_test_user = true
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].enabled == false
    error_message = "A normal apply must keep the E2E test user disabled"
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].id != "" && aws_cognito_user.e2e_admin[0].sub != ""
    error_message = "Disabling must update the existing user in place, never replace it"
  }

  assert {
    condition     = aws_cognito_user_in_group.e2e_admin[0].id != "" && aws_cognito_user_in_group.e2e_admin[0].group_name == aws_cognito_user_group.admin.name
    error_message = "Disabling must keep the existing admin group membership"
  }

  assert {
    condition     = aws_ssm_parameter.e2e_admin_password[0].version > 0 && aws_ssm_parameter.e2e_admin_email[0].version > 0
    error_message = "Disabling must keep the existing SSM parameters"
  }

  assert {
    condition     = nonsensitive(length(random_password.e2e_admin[0].result) > 0 && aws_cognito_user.e2e_admin[0].password == random_password.e2e_admin[0].result)
    error_message = "Disabling must not regenerate or change the password"
  }
}

# Test 36a-36b: 無効のまま apply された既存ユーザーを、置換・資格情報の書き換えなしに
# in-place で有効へ戻す (DEV の再有効化。承認の検査は rotate_dev_access.py guard-plan)。
run "e2e_user_existing_disabled_state" {
  command   = apply
  state_key = "e2e_sign_in_toggle"

  variables {
    user_pool_name       = "test-blog-user-pool"
    environment          = "dev"
    create_e2e_test_user = true
  }

  override_resource {
    target = aws_cognito_user_pool.main
    values = { id = "ap-northeast-1_Fixture00" }
  }

  override_resource {
    target = aws_ssm_parameter.e2e_admin_password
    values = { version = 3 }
  }

  override_resource {
    target = aws_ssm_parameter.e2e_admin_email
    values = { version = 1 }
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].enabled == false
    error_message = "Fixture must start from a disabled user in state"
  }
}

run "e2e_user_re_enabled_in_place_without_touching_credentials" {
  command   = plan
  state_key = "e2e_sign_in_toggle"

  variables {
    user_pool_name        = "test-blog-user-pool"
    environment           = "dev"
    create_e2e_test_user  = true
    e2e_test_user_enabled = true
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].enabled == true
    error_message = "e2e_test_user_enabled = true must enable the existing user"
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].id != "" && aws_cognito_user.e2e_admin[0].sub != ""
    error_message = "Re-enabling must update the existing user in place, never replace it"
  }

  assert {
    condition     = aws_cognito_user_in_group.e2e_admin[0].id != "" && aws_cognito_user_in_group.e2e_admin[0].group_name == aws_cognito_user_group.admin.name
    error_message = "Re-enabling must keep the existing admin group membership"
  }

  assert {
    condition     = aws_ssm_parameter.e2e_admin_password[0].version == 3 && aws_ssm_parameter.e2e_admin_email[0].version == 1
    error_message = "Re-enabling must not rewrite or recreate the SSM parameters"
  }

  assert {
    condition     = nonsensitive(length(random_password.e2e_admin[0].result) > 0 && aws_cognito_user.e2e_admin[0].password == random_password.e2e_admin[0].result)
    error_message = "Re-enabling must not regenerate or change the password"
  }
}

# Test 36c-36d: e2e_sign_in_approval は順序制御のみ。値を渡しても有効化の結果・資格情報は
# 変わらず、空の値は前提条件で止まる (承認の内容は rotate_dev_access.py guard-plan が判定)。
run "e2e_user_re_enabled_after_an_approval_record" {
  command   = plan
  state_key = "e2e_sign_in_toggle"

  variables {
    user_pool_name        = "test-blog-user-pool"
    environment           = "dev"
    create_e2e_test_user  = true
    e2e_test_user_enabled = true
    e2e_sign_in_approval  = "2026-02-01T00:00:00Z fixture-approval"
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].enabled == true && aws_ssm_parameter.e2e_admin_password[0].version == 3
    error_message = "An approval record must only order the update, not change its result"
  }

  assert {
    condition     = nonsensitive(aws_cognito_user.e2e_admin[0].password == random_password.e2e_admin[0].result)
    error_message = "An approval record must not change the password"
  }
}

run "e2e_blank_sign_in_approval_is_refused" {
  command   = plan
  state_key = "e2e_sign_in_toggle"

  variables {
    user_pool_name        = "test-blog-user-pool"
    environment           = "dev"
    create_e2e_test_user  = true
    e2e_test_user_enabled = true
    e2e_sign_in_approval  = "   "
  }

  expect_failures = [aws_cognito_user.e2e_admin]
}

# =============================================================================
# E2E credential generations (fictitious local values only)
# =============================================================================
# Generation B stands for a password written outside the generator's current
# value. Each step shares one state (state_key) and checks behaviour, not just
# configuration, so a fixed SSM value or a missing ignore/trigger fails here.

# Test 37: 作成時は SSM と Cognito が生成器と同じ世代になる (generation B)
run "e2e_generation_created" {
  command   = apply
  state_key = "e2e_generations"

  variables {
    user_pool_name       = "test-blog-user-pool"
    environment          = "dev"
    create_e2e_test_user = true
  }

  override_resource {
    target = aws_cognito_user_pool.main
    values = { id = "ap-northeast-1_Fixture00" }
  }

  override_resource {
    target = random_password.e2e_admin
    values = { result = "fixture-generation-b" }
  }

  override_resource {
    target = aws_ssm_parameter.e2e_admin_password
    values = { version = 7 }
  }

  assert {
    condition     = nonsensitive(aws_ssm_parameter.e2e_admin_password[0].value == random_password.e2e_admin[0].result)
    error_message = "The SSM parameter must be created from the generator, not a fixed value"
  }

  assert {
    condition     = nonsensitive(aws_cognito_user.e2e_admin[0].password == random_password.e2e_admin[0].result)
    error_message = "The Cognito user must be created with the generator's value"
  }
}

# Test 38: 生成器だけが別の世代 (A) になり、SSM は B のまま残った状態を作る。
# 外部で SSM を B に更新した後に生成器へ旧世代が残る状況と同じ形になる。
run "e2e_generation_diverged" {
  command   = apply
  state_key = "e2e_generations"

  variables {
    user_pool_name       = "test-blog-user-pool"
    environment          = "dev"
    create_e2e_test_user = true
  }

  plan_options {
    replace = [random_password.e2e_admin[0]]
    target  = [random_password.e2e_admin[0], aws_cognito_user.e2e_admin[0]]
  }

  assert {
    condition     = nonsensitive(random_password.e2e_admin[0].result != "fixture-generation-b" && aws_cognito_user.e2e_admin[0].password == random_password.e2e_admin[0].result)
    error_message = "Fixture must move only the generator and Cognito to a different generation"
  }
}

# Test 39: 通常の apply は SSM を生成器の世代へ書き戻さず、ユーザーは無効のまま
run "e2e_normal_apply_keeps_external_generation" {
  command   = apply
  state_key = "e2e_generations"

  variables {
    user_pool_name       = "test-blog-user-pool"
    environment          = "dev"
    create_e2e_test_user = true
  }

  assert {
    condition     = nonsensitive(aws_ssm_parameter.e2e_admin_password[0].value) == "fixture-generation-b"
    error_message = "A normal apply must never write the generator's older value back to SSM"
  }

  assert {
    condition     = nonsensitive(random_password.e2e_admin[0].result != aws_ssm_parameter.e2e_admin_password[0].value)
    error_message = "The generator must still hold a different generation (fixture sanity)"
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].enabled == false
    error_message = "A normal apply must keep the E2E user disabled"
  }
}

# Test 40: 明示回転 (生成器の -replace) は既存ユーザーのパスワードだけを新しい世代に
# 更新し、SSM パラメータは削除・再作成も上書きもしない (version が変わらない)。
# SSM への書込みは apply 後に scripts/rotate_dev_access.py sync-e2e が同じ
# パラメータを上書きして行う。
run "e2e_explicit_rotation_keeps_ssm_for_sync" {
  command   = apply
  state_key = "e2e_generations"

  variables {
    user_pool_name       = "test-blog-user-pool"
    environment          = "dev"
    create_e2e_test_user = true
  }

  plan_options {
    replace = [random_password.e2e_admin[0]]
  }

  assert {
    condition     = nonsensitive(aws_ssm_parameter.e2e_admin_password[0].value) == "fixture-generation-b" && aws_ssm_parameter.e2e_admin_password[0].version == 7
    error_message = "Rotation must neither recreate nor rewrite the existing SSM parameter in Terraform"
  }

  assert {
    condition = nonsensitive(
      aws_cognito_user.e2e_admin[0].password == random_password.e2e_admin[0].result &&
      random_password.e2e_admin[0].result != "fixture-generation-b"
    )
    error_message = "Rotation must update the existing user's password to the new generation"
  }

  assert {
    condition     = aws_cognito_user.e2e_admin[0].enabled == false
    error_message = "Explicit rotation must not re-enable the E2E user"
  }
}
