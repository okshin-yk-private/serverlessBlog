#!/usr/bin/env bash
# Keep Cognito's required MFA intact while bootstrapping the new MFA factor.
# Run from the repository root after terraform init. Uses the existing AWS session.
set -euo pipefail
TARGET_ENV="${1:?Expected dev or prd}"
case "$TARGET_ENV" in dev|prd) ;; *) exit 1 ;; esac
# The routine workflow exports the saved-plan gate as a shell function.
# Check the actual child too, before it can run any Terraform operation.
if [[ "${DEV_ROUTINE_APPLY:-false}" == true && "$TARGET_ENV" == dev && $(type -t terraform) != function ]]; then
  echo "Missing DEV saved-plan gate" >&2
  exit 1
fi
ROTATION_ARGS=()
if [ "${ROTATE_DEV_ACCESS:-false}" = true ]; then
  if [ "$TARGET_ENV" != dev ]; then
    echo "Credential rotation is restricted to DEV"
    exit 1
  fi
  ROTATION_ARGS=(
    '-replace=module.auth.random_password.e2e_admin[0]'
    '-replace=module.api.aws_api_gateway_api_key.cloudfront[0]'
  )
fi
# hashicorp/setup-terraform's wrapper copies Terraform's stdout/stderr into step
# outputs (GITHUB_OUTPUT), bypassing the redirections below. Plan/show/state
# output holds credentials, so refuse to run under it in DEV (where the E2E
# guard and rotation also read state). PRD is left to its own change.
if [ "$TARGET_ENV" = dev ] && command -v terraform-bin >/dev/null 2>&1; then
  echo "Terraform wrapper detected; set terraform-wrapper: 'false'" >&2
  exit 1
fi
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
TF_DIR="$ROOT_DIR/terraform/environments/$TARGET_ENV"
HELPER="$ROOT_DIR/scripts/configure_passkey_mfa.py"
# Wait for another holder of the shared state lock (for example a merge-queue CI
# plan) instead of failing immediately (#738).
LOCK_TIMEOUT="-lock-timeout=10m"
# Saved plans and show output can include plaintext credentials.
umask 077
PLAN_DIR=$(mktemp -d)
trap 'rm -rf "$PLAN_DIR"' EXIT
# Use the same monotonic clock on the Linux runner and local macOS Bash.
monotonic_ms() {
  python3 -S -c 'import time; print(time.monotonic_ns() // 1000000)'
}

# Only time single commands or explicitly checked functions. Bash disables
# errexit inside functions called in an OR list. Never log argv or output.
timed() {
  local phase=$1 started finished rc=0 status=succeeded
  shift
  started=$(monotonic_ms)
  # A rejected DEV guard may include an address or provider diagnostics.
  # Only decision stdout (captured by the caller) and the count summary
  # may leave a Python helper. Preserve the exit status in every branch.
  if [[ "$TARGET_ENV" == dev && "${DEV_ROUTINE_APPLY:-false}" == true && "$1" == python3 ]]; then
    case "$phase" in
      inspect-tier|inspect-mfa|*-mfa-check|sms-recovery-check|*-summary)
        "$@" 2>/dev/null || rc=$? ;;
      *) "$@" >/dev/null 2>&1 || rc=$? ;;
    esac
  else
    "$@" || rc=$?
  fi
  finished=$(monotonic_ms)
  if (( rc != 0 )); then status=failed; fi
  # Keep stdout available for machine-readable decisions.
  printf '{"event":"terraform-deploy-phase","phase":"%s","durationMs":%d,"status":"%s"}\n' \
    "$phase" "$((finished - started))" "$status" >&2
  return "$rc"
}

# Render exactly once per saved plan. Never consume partial output on error.
render_plan() {
  terraform -chdir="$TF_DIR" show -json "$1" >"$PLAN_DIR/plan.json" 2>"$PLAN_DIR/show.log"
}

# Some provider attributes (notably usage_plan_key.value) lack Sensitive even
# though they hold credentials. Never publish human-readable plan/apply output.
terraform_private() {
  local rc=0
  if [[ "$TARGET_ENV" == dev && "${DEV_ROUTINE_APPLY:-false}" == true && "$1" == apply ]]; then
    # The DEV workflow wrapper closes FD 3 before invoking Terraform.
    terraform -chdir="$TF_DIR" "$@" 3>&2 >"$PLAN_DIR/terraform.log" 2>&1 || rc=$?
  else
    terraform -chdir="$TF_DIR" "$@" >"$PLAN_DIR/terraform.log" 2>&1 || rc=$?
  fi
  if (( rc != 0 )); then
    echo "Terraform operation failed; raw diagnostics are not published"
    return "$rc"
  fi
}

# Every DEV apply stage, including tier-upgrade and the targeted SMS recovery,
# must not write an older E2E password generation, and must not re-enable the
# E2E user unless that normal plan records a newer reviewed approval issued after
# the user's last change and carries no other change (rotate_dev_access.py).
# Only the final plan of an explicit rotation may move it to a new generation.
E2E_GUARD_MODE=normal
guard_e2e_plan() {
  local stage=$1 mode=$2
  if [ "$TARGET_ENV" = dev ]; then
    timed "$stage-e2e-check" python3 "$ROOT_DIR/scripts/rotate_dev_access.py" guard-plan --mode "$mode" <"$PLAN_DIR/plan.json"
  fi
}

prepare_plan() {
  local stage=$1
  shift
  timed "$stage-plan" terraform_private plan "$LOCK_TIMEOUT" "$@" -out="$PLAN_DIR/plan"
  timed "$stage-show" render_plan "$PLAN_DIR/plan"
  timed "$stage-backup-check" python3 "$ROOT_DIR/scripts/ci/check_backup_plan.py" <"$PLAN_DIR/plan.json"
  guard_e2e_plan "$stage" "$E2E_GUARD_MODE"
  PLAN_STATUS=$(timed "$stage-mfa-check" python3 "$HELPER" --environment "$TARGET_ENV" --check-plan <"$PLAN_DIR/plan.json")
}

prepare_final_plan() {
  if [ "${ROTATE_DEV_ACCESS:-false}" = true ]; then
    E2E_GUARD_MODE=rotation
    prepare_plan final "${ROTATION_ARGS[@]}"
    E2E_GUARD_MODE=normal
  else
    prepare_plan final
  fi
}

apply_checked_plan() {
  local stage=$1
  if [ "$PLAN_STATUS" != ready ]; then
    echo "Full plan did not confirm IAM prerequisites; refusing apply" >&2
    exit 1
  fi
  if [ "$stage" = final ] && [ "${ROTATE_DEV_ACCESS:-false}" = true ]; then
    timed "$stage-rotation-capture" python3 "$ROOT_DIR/scripts/rotate_dev_access.py" capture-plan <"$PLAN_DIR/plan.json"
  fi
  timed "$stage-summary" python3 "$ROOT_DIR/scripts/ci/summarize_plan.py" <"$PLAN_DIR/plan.json"
  rm -f "$PLAN_DIR/plan.json"
  timed "$stage-apply" terraform_private apply "$LOCK_TIMEOUT" -auto-approve "$PLAN_DIR/plan"
  echo "Terraform apply completed"
  if [ "$stage" = final ] && [ "${ROTATE_DEV_ACCESS:-false}" = true ]; then
    # Terraform never writes the existing E2E SSM parameter; overwrite it in place
    # only after the Cognito update applied. A failed apply skips this step.
    timed "$stage-e2e-sync" python3 "$ROOT_DIR/scripts/rotate_dev_access.py" sync-e2e </dev/null
  fi
}

restore_sms_prerequisites() {
  local status
  timed sms-recovery-plan terraform_private plan "$LOCK_TIMEOUT" \
    -target=aws_iam_role.legacy_cognito_sms \
    -target=aws_iam_role_policy.legacy_cognito_sms -out="$PLAN_DIR/sms-recovery"
  timed sms-recovery-show render_plan "$PLAN_DIR/sms-recovery"
  guard_e2e_plan sms-recovery targeted
  status=$(timed sms-recovery-check python3 "$HELPER" --environment dev --check-sms-recovery-plan <"$PLAN_DIR/plan.json")
  rm -f "$PLAN_DIR/plan.json"
  case "$status" in
    ready) return 0 ;;
    recover) timed sms-recovery-apply terraform_private apply "$LOCK_TIMEOUT" -auto-approve "$PLAN_DIR/sms-recovery" ;;
    *) echo "Invalid SMS recovery decision" >&2; exit 1 ;;
  esac
}

if [ "$TARGET_ENV" = prd ]; then
  # This readback must succeed before tier upgrades or passkey configuration.
  timed require-production-mfa python3 "$HELPER" --environment prd --require-production-mfa
fi
NEEDS_UPGRADE=$(timed inspect-tier python3 "$HELPER" --environment "$TARGET_ENV" --inspect-tier)
case "$NEEDS_UPGRADE" in true|false) ;; *) echo "Invalid tier decision" >&2; exit 1 ;; esac
PLAN_STATUS=unprepared
if [ "$TARGET_ENV" = dev ] && [ "$NEEDS_UPGRADE" = false ]; then
  NEEDS_MFA=$(timed inspect-mfa python3 "$HELPER" --environment dev --inspect-mfa)
  case "$NEEDS_MFA" in true|false) ;; *) echo "Invalid MFA decision" >&2; exit 1 ;; esac
  if [ "$NEEDS_MFA" = false ]; then
    # No Cognito writes needed. The full plan can prove both IAM resources
    # are unchanged, avoiding a separate targeted plan and apply.
    prepare_final_plan
    case "$PLAN_STATUS" in
      ready) echo "DEV SMS IAM unchanged; skipping targeted recovery" ;;
      recover) rm -f "$PLAN_DIR/plan" "$PLAN_DIR/plan.json" ;;
      *) echo "Invalid full plan decision" >&2; exit 1 ;;
    esac
  fi
fi
if [ "$PLAN_STATUS" != ready ]; then
  if [ "$TARGET_ENV" = dev ]; then
    restore_sms_prerequisites
  fi
  if [ "$NEEDS_UPGRADE" = true ]; then
    prepare_plan tier-upgrade -var='enable_passkeys=false'
    apply_checked_plan tier-upgrade
  fi
  # Restore IAM before any Cognito writes. Always replan after a write.
  timed configure-mfa python3 "$HELPER" --environment "$TARGET_ENV"
  prepare_final_plan
fi
apply_checked_plan final
timed verify-mfa python3 "$HELPER" --environment "$TARGET_ENV" --check-only
