#!/usr/bin/env bash
# Emit component flags from a complete Git event range. No network or AWS calls.
set -euo pipefail

MODE="${1:?Expected ci or deploy}"
BASE="${2:?Expected base SHA}"
HEAD_SHA="${3:?Expected head SHA}"
case "$MODE" in ci|deploy) ;; *) echo "Unknown mode: $MODE" >&2; exit 1 ;; esac
git cat-file -e "$HEAD_SHA^{commit}"
if [[ "$BASE" =~ ^0+$ ]]; then
  # First push of a branch: compare against the empty tree.
  BASE=$(git hash-object -t tree /dev/null)
else
  # A missing base must fail, never silently select no work.
  git cat-file -e "$BASE^{commit}"
  if [ "$MODE" = ci ]; then
    BASE=$(git merge-base "$BASE" "$HEAD_SHA")
  fi
fi

CHANGED_PATHS=$(mktemp)
trap 'rm -f "$CHANGED_PATHS"' EXIT
# Disable rename detection so both the removed and added paths select work.
# NUL delimiters preserve spaces and newlines in filenames.
git diff --no-renames --name-only -z "$BASE" "$HEAD_SHA" -- > "$CHANGED_PATHS"
ASTRO=false
ADMIN=false
INFRASTRUCTURE=false
DEPLOY_SCRIPTS=false
GO=false
TERRAFORM=false
DEV_ROUTINE=false
DEPLOY_TRIGGER=false
while IFS= read -r -d '' CHANGED_PATH; do
  case "$CHANGED_PATH" in
    scripts/configure_passkey_mfa.py|scripts/deploy_passkey_infrastructure.sh|scripts/rotate_dev_access.py) INFRASTRUCTURE=true; ADMIN=true ;;
    terraform/*|.terraform-version) INFRASTRUCTURE=true; TERRAFORM=true ;;
    go-functions/*) INFRASTRUCTURE=true; GO=true ;;
    frontend/public-astro/*|.github/actions/cache-astro-images/*) ASTRO=true ;;
    frontend/admin/*) ADMIN=true ;;
    frontend/shared-ui/*|package.json|bun.lock|bunfig.toml|tsconfig*.json)
      ASTRO=true; ADMIN=true ;;
    scripts/deploy/*) ASTRO=true; DEPLOY_SCRIPTS=true ;;
  esac
  if [ "$MODE" = ci ]; then
    # The push paths of deploy.yml (kept equal by tests/config). Such a push
    # also applies infrastructure left undeployed by an earlier one.
    case "$CHANGED_PATH" in
      terraform/*|go-functions/*|frontend/*|package.json|bun.lock|bunfig.toml|tsconfig*.json|\
      scripts/deploy/*|scripts/configure_passkey_mfa.py|scripts/deploy_passkey_infrastructure.sh|scripts/rotate_dev_access.py|\
      scripts/ci/detect-changes.sh|scripts/ci/deploy-base.sh|scripts/ci/verify-public-contract.sh|scripts/ci/verify_public_contract.py|\
      scripts/ci/dev_e2e_auth.py|scripts/ci/dev_oidc_auth.py|scripts/ci/check_dev_routine_plan.py|\
      .github/workflows/deploy.yml|.github/actions/cache-astro-images/*|tests/e2e/*|tests/config/*|playwright.aws.config.ts)
        DEPLOY_TRIGGER=true ;;
    esac
    case "$CHANGED_PATH" in
      playwright.config.ts|tests/e2e/specs/home.spec.ts|tests/e2e/specs/article.spec.ts|tests/e2e/specs/editorial.spec.ts)
        ASTRO=true ;;
      playwright.admin.config.ts|playwright.passkey.config.ts|tests/e2e/passkeys/*|tests/e2e/specs/admin-*)
        ADMIN=true ;;
      tests/e2e/*|playwright.aws.config.ts|.github/workflows/ci-secure.yml|.github/actions/setup-bun-deps/*|scripts/ci/*|tests/config/*|.prettierrc*|.prettierignore)
        ASTRO=true; ADMIN=true ;;
    esac
    # Changes to the workflow itself, its composite actions or the CI scripts
    # can alter go/terraform job behavior even when no go-functions/terraform
    # path changed. Fail closed by running both (mirrors the astro/admin rule
    # above for the same paths).
    case "$CHANGED_PATH" in
      .github/workflows/ci-secure.yml|.github/actions/*|scripts/ci/*)
        GO=true; TERRAFORM=true ;;
    esac
    # Hold every change that can reach the DEV apply, including the gate and
    # its workflows, to the same strict plan decision as Deploy.
    if [ "$INFRASTRUCTURE" = true ] || [ "$TERRAFORM" = true ] || [ "$CHANGED_PATH" = .github/workflows/deploy.yml ]; then
      DEV_ROUTINE=true
    fi
  fi
done < "$CHANGED_PATHS"

if [ "$MODE" = ci ]; then
  printf 'astro=%s\nadmin=%s\ninfrastructure=%s\ndeploy-scripts=%s\ngo=%s\nterraform=%s\n' \
    "$ASTRO" "$ADMIN" "$INFRASTRUCTURE" "$DEPLOY_SCRIPTS" "$GO" "$TERRAFORM"
  printf 'dev-routine=%s\ndeploy-trigger=%s\n' "$DEV_ROUTINE" "$DEPLOY_TRIGGER"
else
  printf 'astro=%s\nadmin=%s\ninfrastructure=%s\ndeploy-scripts=%s\n' \
    "$ASTRO" "$ADMIN" "$INFRASTRUCTURE" "$DEPLOY_SCRIPTS"
fi
