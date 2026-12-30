#!/usr/bin/env python3
"""Rotate the DEV gate through Deploy; never print credentials or HTTP bodies.

The receipt stays on the runner until the always-run cleanup step. A failed apply
must be recovered by deploying the NEW SSM value, never restoring an exposed one.
An interrupted E2E rotation is recovered by another explicit rotation only in the
cases e2e_preflight accepts; other cases stop before any write and need a
separate, explicitly approved recovery. Rotation never re-enables the E2E user;
only a normal deploy that carries a new reviewed sign-in approval may.
"""

import argparse
import base64
from contextlib import ExitStack
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

PREFIX = "/serverless-blog/dev"
DEV_ACCOUNT = "881302602065"
PROBE_PATHS = ("/", "/admin/", "/api/posts", "/images/__rotation_check__", "/_astro/__rotation_check__")
E2E_PASSWORD = "module.auth.random_password.e2e_admin[0]"
E2E_USER = "module.auth.aws_cognito_user.e2e_admin[0]"
ORIGIN_KEY = "module.api.aws_api_gateway_api_key.cloudfront[0]"
DEV_SESSION = "random_password.dev_access_session[0]"
ORIGIN_BINDING = "module.api.aws_api_gateway_usage_plan_key.cloudfront[0]"
E2E_MEMBERSHIP = "module.auth.aws_cognito_user_in_group.e2e_admin[0]"
E2E_SSM_PASSWORD = "module.auth.aws_ssm_parameter.e2e_admin_password[0]"
E2E_SSM_EMAIL = "module.auth.aws_ssm_parameter.e2e_admin_email[0]"
E2E_ADDRESSES = (E2E_PASSWORD, E2E_USER, E2E_MEMBERSHIP, E2E_SSM_PASSWORD, E2E_SSM_EMAIL)
# Reviewed, one-shot approval for moving the disabled E2E user to enabled
# (terraform/environments/dev/main.tf), formatted "<UTC issue time> <reason>".
# Only a plan that records a NEWER approval may re-enable, and only while the
# user has not changed since the approval was issued; an unchanged, older,
# deleted or lost approval never re-authorizes a later disable.
E2E_SIGN_IN_APPROVAL = "terraform_data.e2e_admin_sign_in_approval"
APPROVAL_WRITES = (["create"], ["update"], ["delete", "create"], ["create", "delete"])
APPROVAL_FORMAT = re.compile(r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z) [0-9a-z][0-9a-z-]{2,63}")
APPROVAL_CLOCK_SKEW_SECONDS = 300
USER_POOL = "module.auth.aws_cognito_user_pool.main"
# Anchored on this file: the Deploy workflow runs the deploy script (and so this
# helper) from terraform/environments/dev, prepare/verify run from the repo root.
TF_DIR = str(Path(__file__).resolve().parents[1] / "terraform" / "environments" / "dev")
# Provider-computed Cognito user attributes that may be refreshed without a write.
USER_COMPUTED = {"id", "creation_date", "last_modified_date", "mfa_setting_list",
                 "preferred_mfa_setting", "status", "sub"}
# Only tag changes skip PutParameter in the provider; any other SSM update resends the value.
SSM_METADATA = {"tags", "tags_all"}
E2E_SSM_NAME = PREFIX + "/e2e/admin-password"


class RotationError(Exception):
    """Only fixed, non-secret diagnostics may reach the workflow log."""


def require(condition, message):
    if not condition:
        raise RotationError(message)


def aws(*args, payload=None, timeout=60):
    command = ["aws", *args, "--output", "json", "--no-cli-pager"]
    try:
        with ExitStack() as stack:
            if payload is not None:
                # The AWS CLI rejects cli-input-json via /dev/stdin. A real,
                # mode-0600 file is supported; only its path enters argv.
                stream = stack.enter_context(tempfile.NamedTemporaryFile(
                    mode="w", prefix="dev-rotation-", suffix=".json", dir=os.environ.get("RUNNER_TEMP")))
                json.dump(payload, stream)
                stream.flush()
                command += ["--cli-input-json", "file://" + stream.name]
            result = subprocess.run(command, text=True, capture_output=True, timeout=timeout, check=False)
            category = "unclassified"
            for code in ("AccessDeniedException", "AccessDenied", "ValidationException", "ParamValidation",
                         "ParameterNotFound", "InvalidKeyId", "ThrottlingException", "ExpiredTokenException"):
                if "(" + code + ")" in result.stderr:
                    category = code
                    break
            require(result.returncode == 0, f"AWS {args[0]}/{args[1]} failed ({category}); response suppressed")
            return json.loads(result.stdout or "{}")
    except (OSError, subprocess.TimeoutExpired, ValueError) as error:
        raise RotationError("AWS operation failed; details suppressed") from error


def parameter(suffix):
    return aws("ssm", "get-parameter", "--name", PREFIX + suffix, "--with-decryption")["Parameter"]["Value"]


def terraform_state():
    """Read the current DEV state in memory. It holds credentials: never print it."""
    # hashicorp/setup-terraform's wrapper copies stdout/stderr into step outputs,
    # which would put the state JSON into GITHUB_OUTPUT. Refuse to run under it.
    require(shutil.which("terraform-bin") is None,
            "Terraform wrapper detected; set terraform-wrapper: 'false' before reading state")
    try:
        result = subprocess.run(["terraform", "-chdir=" + TF_DIR, "show", "-json"],
                                text=True, capture_output=True, timeout=300, check=False)
        require(result.returncode == 0, "Terraform state read failed; details suppressed")
        state = json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError) as error:
        raise RotationError("Terraform state read failed; details suppressed") from error
    resources = {}
    def walk(module):
        for resource in module.get("resources", []):
            resources[resource.get("address")] = resource.get("values") or {}
        for child in module.get("child_modules", []):
            walk(child)
    walk((state.get("values") or {}).get("root_module") or {})
    return resources


def cognito_enabled(pool, username):
    enabled = aws("cognito-idp", "admin-get-user", "--user-pool-id", pool, "--username", username).get("Enabled")
    require(isinstance(enabled, bool), "E2E user sign-in state could not be confirmed")
    return enabled


def e2e_parameter():
    """Current value, version and encryption settings of the existing E2E password parameter."""
    metadata = aws("ssm", "describe-parameters", "--parameter-filters",
                   "Key=Name,Option=Equals,Values=" + E2E_SSM_NAME)["Parameters"]
    require(len(metadata) == 1, "E2E password parameter is missing; Terraform would recreate it from "
            "the generator. Needs a separate, explicitly approved recovery")
    meta = metadata[0]
    require(meta.get("Type") == "SecureString" and meta.get("KeyId") and meta.get("Tier") in ("Standard", "Advanced"),
            "E2E password parameter is not a SecureString with a known key and tier")
    current = aws("ssm", "get-parameter", "--name", E2E_SSM_NAME, "--with-decryption")["Parameter"]
    require(current.get("Value") and isinstance(current.get("Version"), int),
            "E2E password parameter value or version is unavailable")
    return {"value": current["Value"], "version": current["Version"],
            "key_id": meta["KeyId"], "tier": meta["Tier"]}


def e2e_preflight():
    """Identify the E2E user and classify its credential state before any credential is written.

    Forward recovery from an interrupted rotation is allowed only when the
    generator holds a value that was never published (it differs from both the
    Terraform-recorded Cognito password and the live SSM value); the next
    rotation then replaces it again. Anything else stops here, before the Basic
    password changes.
    """
    state = terraform_state()
    require(all(address in state for address in (*E2E_ADDRESSES, USER_POOL)),
            "E2E resources missing from state; target is unknown")
    user = state[E2E_USER]
    username, pool = user.get("username"), user.get("user_pool_id")
    require(username and username == state[E2E_SSM_EMAIL].get("value") == parameter("/e2e/admin-email"),
            "E2E username does not match its parameter; target is unknown")
    require(pool and pool == state[USER_POOL].get("id") == parameter("/cognito/user-pool-id"),
            "E2E user pool does not match; target is unknown")
    require(cognito_enabled(pool, username) is expected_sign_in(),
            "E2E user sign-in state differs from the intended state; stop before rotating")
    ssm = e2e_parameter()
    generator, recorded = state[E2E_PASSWORD].get("result"), user.get("password")
    require(generator and recorded,
            "Terraform has no recorded E2E password; needs a separate, explicitly approved recovery")
    resume = generator != recorded
    require(not resume or generator != ssm["value"],
            "E2E generator was published without the matching Cognito record; needs a separate recovery")
    if resume:
        print("Previous E2E rotation stopped before Cognito was updated; rotating forward to a new generation")
    return {"e2e_username": username, "user_pool_id": pool, "e2e_ssm_before": ssm["value"],
            "e2e_ssm_version": ssm["version"], "e2e_ssm_key_id": ssm["key_id"], "e2e_ssm_tier": ssm["tier"],
            "e2e_resume": resume}


def sync_e2e(receipt):
    """Write the new generation to the same SSM parameter after the Cognito update applied.

    Overwrites the existing SecureString in place with its recorded key and tier,
    so tags and version history are kept. Stops without writing when Terraform's
    record, the parameter's settings or its version differ from what was checked.
    """
    data = json.loads(receipt.read_text())
    require(all(data.get(key) for key in ("old_e2e_password", "e2e_ssm_before", "e2e_ssm_version",
                                          "e2e_ssm_key_id", "e2e_ssm_tier")),
            "Rotation receipt lacks the E2E preflight; nothing written")
    state = terraform_state()
    generator = state.get(E2E_PASSWORD, {}).get("result")
    require(generator and state.get(E2E_USER, {}).get("password") == generator,
            "Terraform did not record the new password on the E2E user; SSM left unchanged. "
            "Recover with another explicit rotation")
    require(generator not in (data["old_e2e_password"], data["e2e_ssm_before"]),
            "E2E generator was not replaced; SSM left unchanged")
    current = e2e_parameter()
    require(current["key_id"] == data["e2e_ssm_key_id"] and current["tier"] == data["e2e_ssm_tier"],
            "E2E password parameter encryption settings changed; SSM left unchanged")
    require(current["value"] == data["e2e_ssm_before"] and current["version"] == data["e2e_ssm_version"],
            "E2E password parameter changed during rotation; SSM left unchanged")
    aws("ssm", "put-parameter", payload={"Name": E2E_SSM_NAME, "Value": generator, "Type": "SecureString",
        "Overwrite": True, "KeyId": data["e2e_ssm_key_id"], "Tier": data["e2e_ssm_tier"]})
    written = e2e_parameter()
    require(written["value"] == generator and written["version"] == data["e2e_ssm_version"] + 1 and
            written["key_id"] == data["e2e_ssm_key_id"] and written["tier"] == data["e2e_ssm_tier"],
            "E2E password parameter readback mismatch after overwrite")
    print("E2E password parameter overwritten in place with the new generation (key, tier and history kept)")


def authorization(username, password):
    return "Basic " + base64.b64encode(f"{username}:{password}".encode()).decode()


def session_cookie(set_cookie):
    value = set_cookie.split(";", 1)[0].strip()
    # Accept the current token and the legacy hex token on the first rollout.
    if re.fullmatch(r"__Host-dev-access=(?:[A-Za-z0-9]{48}|[a-f0-9]{64})", value):
        return value
    return ""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def probe(url, headers):
    # Do not forward credentials to a redirect target, or print response bodies.
    request = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=15) as response:
            return response.status, response.headers.get("Set-Cookie", "")
    except urllib.error.HTTPError as error:
        return error.code, ""
    except (urllib.error.URLError, TimeoutError, OSError):
        return 0, ""


def context():
    require(os.environ.get("GITHUB_ACTIONS") == "true" and
            os.environ.get("GITHUB_REF") == "refs/heads/develop",
            "Rotation is restricted to the develop GitHub Actions workflow")
    require(aws("sts", "get-caller-identity")["Account"] == DEV_ACCOUNT, "Unexpected AWS account")
    return Path(os.environ["RUNNER_TEMP"]) / "dev-access-rotation.json"


def prepare(receipt):
    require(not receipt.exists(), "Rotation receipt already exists; do not rotate twice in one job")
    username = parameter("/basic-auth/username")
    password = parameter("/basic-auth/password")
    url = parameter("/cdn/public-url").rstrip("/")
    parsed = urllib.parse.urlsplit(url)
    require(parsed.scheme == "https" and parsed.hostname and not parsed.username and
            not parsed.password and parsed.path == "" and not parsed.query and not parsed.fragment,
            "Unexpected DEV public URL")
    require(username and password, "DEV credentials are empty")
    metadata = aws("ssm", "describe-parameters", "--parameter-filters",
                   "Key=Name,Option=Equals,Values=" + PREFIX + "/basic-auth/password")["Parameters"]
    require(len(metadata) == 1 and metadata[0].get("Type") == "SecureString" and
            metadata[0].get("KeyId") and metadata[0].get("Tier") in ("Standard", "Advanced"),
            "Cannot safely preserve the existing SSM encryption key and tier")
    status, issued_cookie = probe(url + "/admin/", {"Authorization": authorization(username, password)})
    old_cookie = session_cookie(issued_cookie)
    require(status == 200 and old_cookie, "Current SSM credentials did not issue a DEV session; resolve drift before rotating")
    require(probe(url + "/admin/", {"Cookie": old_cookie})[0] == 200,
            "Current DEV session does not authenticate; resolve drift before rotating")
    # E2E target and generation checks run before the Basic password is written.
    e2e = e2e_preflight()
    new_password = secrets.token_urlsafe(48)
    data = {"username": username, "old_password": password, "new_password": new_password,
            "url": url, "old_cookie": old_cookie, "distribution": parameter("/cdn/distribution-id"), **e2e}
    # Create before the mutation so failure handling can still verify/recover.
    fd = os.open(receipt, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as stream:
        json.dump(data, stream)
    aws("ssm", "put-parameter", payload={"Name": PREFIX + "/basic-auth/password",
        "Value": new_password, "Type": "SecureString", "Overwrite": True,
        "KeyId": metadata[0]["KeyId"], "Tier": metadata[0]["Tier"]})
    require(parameter("/basic-auth/password") == new_password, "SSM password readback mismatch")
    print("DEV password updated in SSM; edge invalidation is NOT complete until verification passes")


def expected_sign_in():
    mode = os.environ.get("DEV_E2E_ADMIN_SIGN_IN")
    require(mode in ("enabled", "disabled"), "DEV_E2E_ADMIN_SIGN_IN must be enabled or disabled")
    return mode == "enabled"


def changed_keys(change):
    before, after = change.get("before") or {}, change.get("after") or {}
    unknown = change.get("after_unknown") or {}
    keys = set(before) | set(after) | set(unknown)
    return {key for key in keys if before.get(key) != after.get(key) or unknown.get(key)}


def utc_now():
    return datetime.now(timezone.utc)


def approval_issued_at(value):
    """Issue time of a '<UTC time> <reason>' approval, or None when malformed."""
    match = APPROVAL_FORMAT.fullmatch(value) if isinstance(value, str) else None
    if not match:
        return None
    try:
        return datetime.strptime(match.group(1), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def provider_time(value):
    """An RFC 3339 timestamp from provider state, or None when absent or without a zone."""
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else None


def check_approval_history(approval):
    """The approval record is a monotonic ledger: never deleted, never moved back.

    Only a true first create (no previous state) has no previous value. An update
    or replacement must show a known, well-formed previous value whose output
    agrees with it, and a newer known value; anything else cannot prove the new
    approval is newer and fails closed (e.g. a previous input lost to null).
    """
    if not approval:
        return
    actions = approval.get("actions")
    require(not isinstance(actions, list) or "delete" not in actions or "create" in actions,
            "The E2E sign-in approval record must not be deleted")
    require(actions == ["no-op"] or actions in APPROVAL_WRITES,
            "Unexpected change to the E2E sign-in approval record")
    if actions == ["no-op"]:
        return
    before, after = approval.get("before"), approval.get("after")
    issued = approval_issued_at(after.get("input")) if isinstance(after, dict) else None
    require(issued is not None and not (approval.get("after_unknown") or {}).get("input"),
            "The E2E sign-in approval must record a known, well-formed value")
    if actions == ["create"]:
        require(before is None, "A first create must not carry a previous E2E sign-in approval state")
        return
    previous = approval_issued_at(before.get("input")) if isinstance(before, dict) else None
    require(previous is not None and ("output" not in before or before.get("output") == before.get("input")),
            "The previous E2E sign-in approval is missing, malformed or inconsistent; "
            "a newer issue time cannot be proven")
    require(issued > previous, "The E2E sign-in approval must move to a newer issue time, never back")


def approval_consumable(approval, user_before):
    """True only when this plan records a new approval the user has not outlived.

    Bound to the existing target: the user's refreshed last-modified time must not
    be later than the approval's issue time, so an enable that was interrupted
    before its record was saved, an emergency disable, a lost record or an older
    value all need a newly issued approval.
    """
    if not approval or approval.get("actions") not in APPROVAL_WRITES:
        return False
    if (approval.get("after_unknown") or {}).get("input"):
        return False
    issued = approval_issued_at((approval.get("after") or {}).get("input"))
    modified = provider_time(user_before.get("last_modified_date"))
    return (issued is not None and modified is not None and modified <= issued and
            (issued - utc_now()).total_seconds() <= APPROVAL_CLOCK_SKEW_SECONDS)


def guard_e2e_plan(plan, mode):
    """Refuse any plan that could write an older E2E generation or touch the user's identity.

    Terraform never writes the E2E password parameter after creation in any mode:
    it must stay no-op (tag-only updates allowed), so it is neither rewritten nor
    deleted/recreated. normal: the generator is kept and the user may only move
    to the intended sign-in state; disabled -> enabled additionally needs a newer
    reviewed approval in the same plan, issued after the user's last change, and
    must be the plan's only change besides that approval, while enabled -> enabled
    and any move to disabled need none. The approval record is never deleted or
    moved back to an older issue time. rotation: the generator is replaced and the existing
    user's password is updated in place; sync-e2e later overwrites the same SSM
    parameter. targeted: E2E resources may be absent, and must be no-op when
    present. rotation and targeted plans never re-enable the user or record an
    approval. Values are compared in memory and never printed.
    """
    require(mode in ("normal", "rotation", "targeted"), "Unknown E2E plan guard mode")
    families = {address.rsplit("[", 1)[0] for address in (*E2E_ADDRESSES, E2E_SIGN_IN_APPROVAL)}
    changes, approval, others = {}, None, set()
    for item in plan.get("resource_changes", []):
        address = item.get("address", "")
        if address.split("[", 1)[0] not in families:
            if (item.get("change") or {}).get("actions") != ["no-op"]:
                others.add(address)
            continue
        require(address in (*E2E_ADDRESSES, E2E_SIGN_IN_APPROVAL) and address not in changes and
                not (address == E2E_SIGN_IN_APPROVAL and approval is not None),
                "Unexpected E2E resource instance in plan; target is ambiguous")
        if address == E2E_SIGN_IN_APPROVAL:
            approval = item.get("change") or {}
        else:
            changes[address] = item.get("change") or {}
    check_approval_history(approval)
    if mode != "normal":
        require(approval is None or approval.get("actions") == ["no-op"],
                "Only a normal deploy may record an E2E sign-in approval")
    if mode == "targeted":
        require(all(change.get("actions") == ["no-op"] for change in changes.values()),
                "Targeted plan must not change E2E resources")
        return
    require(set(changes) == set(E2E_ADDRESSES), "E2E resources missing from plan; target is unknown")
    actions = {address: change.get("actions") for address, change in changes.items()}
    require(actions[E2E_MEMBERSHIP] == ["no-op"], "E2E admin group membership must not change")
    for address, label in ((E2E_SSM_EMAIL, "username"), (E2E_SSM_PASSWORD, "password")):
        change = changes[address]
        before, after = change.get("before") or {}, change.get("after") or {}
        require(actions[address] == ["no-op"] or
                (actions[address] == ["update"] and changed_keys(change) <= SSM_METADATA),
                f"Terraform must not write or recreate the E2E {label} parameter")
        require(before.get("type") == after.get("type") == "SecureString" and before.get("name") and
                before.get("name") == after.get("name"),
                f"E2E {label} parameter must stay the same SecureString")
    user = changes[E2E_USER]
    before, after = user.get("before") or {}, user.get("after") or {}
    require(before.get("username") and before.get("username") == after.get("username") and
            before.get("user_pool_id") and before.get("user_pool_id") == after.get("user_pool_id") and
            before.get("sub") and before.get("sub") == after.get("sub"),
            "E2E user identity must not change")
    require(after.get("enabled") is expected_sign_in(),
            "Planned E2E sign-in state differs from the intended state")
    if before.get("enabled") is not True and after.get("enabled") is True:
        # A disabled (or unknown) user may become enabled only through a reviewed,
        # one-shot approval recorded in this same normal plan and issued after the
        # user's last change. An unchanged approval cannot re-enable a user disabled
        # later (e.g. in an emergency), and neither can a recreated or older one.
        require(mode == "normal", "Only a normal deploy may re-enable the E2E user")
        require(approval_consumable(approval, before),
                "Re-enabling the E2E user needs a new reviewed sign-in approval in the same plan, "
                "issued after the user's last change")
        require(not any(value for key, value in (user.get("after_unknown") or {}).items()
                        if key not in USER_COMPUTED),
                "Re-enabling the E2E user must not leave user attributes unknown")
        # The first transition is reviewed as exactly two changes: enabled false -> true
        # and the approval. Anything else (a deferred data read, an update, a
        # replacement, an E2E parameter tag update) stops the deploy before apply.
        require(not others and all(actions[address] == ["no-op"] for address in E2E_ADDRESSES
                                   if address != E2E_USER),
                f"Re-enabling the E2E user must be the plan's only change besides its approval; "
                f"{len(others)} other change(s): {', '.join(sorted(others)[:5]) or 'E2E resources'}")
    require(not after.get("temporary_password") and "temporary_password" not in changed_keys(user),
            "E2E user must not receive a temporary password")
    user_changes = changed_keys(user) - USER_COMPUTED
    if mode == "normal":
        require(actions[E2E_PASSWORD] == ["no-op"], "Only an explicit rotation may regenerate the E2E password")
        require(actions[E2E_USER] in (["no-op"], ["update"]) and user_changes <= {"enabled"},
                "A normal deploy may only change the E2E user's sign-in state, never write its password")
        require(before.get("password") and before.get("password") == after.get("password"),
                "E2E password is missing from or differs in state; run an explicit rotation instead")
        return
    require(set(actions[E2E_PASSWORD] or []) == {"create", "delete"}, "Rotation must replace the E2E generator")
    require(actions[E2E_USER] == ["update"] and "password" in user_changes and user_changes <= {"password", "enabled"} and
            (user.get("after_unknown") or {}).get("password") is True,
            "Rotation must update the existing E2E user's password in place")


def capture_plan(receipt, plan):
    changes = {item["address"]: item["change"] for item in plan["resource_changes"]}
    for address in (E2E_PASSWORD, ORIGIN_KEY, ORIGIN_BINDING):
        require(set(changes.get(address, {}).get("actions", [])) == {"create", "delete"},
                "Rotation plan must replace exactly the expected credential resources")
    require(changes.get(E2E_USER, {}).get("actions") == ["update"],
            "Rotation must update the existing E2E user, never replace the user/pool")
    require(set(changes.get(DEV_SESSION, {}).get("actions", [])) in ({"create"}, {"create", "delete"}),
            "Rotation plan must create or replace the DEV session token")
    require(all("delete" not in change["actions"] or
                address in (E2E_PASSWORD, ORIGIN_KEY, ORIGIN_BINDING, DEV_SESSION)
                for address, change in changes.items()), "Unexpected deletion in rotation plan")
    guard_e2e_plan(plan, "rotation")
    old_password = changes[E2E_PASSWORD]["before"]["result"]
    data = json.loads(receipt.read_text())
    # The SSM value may already be an externally written generation; the rotation
    # moves forward from it and never asks for the older generator value back.
    require(old_password and data.get("e2e_ssm_before") and
            parameter("/e2e/admin-password") == data["e2e_ssm_before"],
            "E2E password parameter changed during rotation; stop and investigate")
    require(changes[E2E_USER]["before"]["username"] == data["e2e_username"] and
            changes[E2E_USER]["before"]["user_pool_id"] == data["user_pool_id"],
            "Rotation plan targets a different E2E user than the preflight")
    data.update({"old_e2e_password": old_password,
                 "old_api_key_id": changes[ORIGIN_KEY]["before"]["id"]})
    require(all(data.get(key) for key in ("old_api_key_id", "e2e_username", "user_pool_id")),
            "Rotation plan is missing existing credential identifiers")
    receipt.write_text(json.dumps(data))
    print("Rotation plan verified: replace DEV E2E password and origin key; preserve Cognito user/pool")


def verify_other_credentials(data):
    # Only an explicit NotFound response proves deletion; access denied/timeouts
    # must not be mistaken for revocation. Do not request or log the key's value.
    result = subprocess.run(["aws", "apigateway", "get-api-key", "--api-key", data["old_api_key_id"],
                             "--no-include-value", "--no-cli-pager"], capture_output=True, text=True, timeout=60)
    require(result.returncode != 0 and "(NotFoundException)" in result.stderr,
            "Old API origin key deletion has not been verified")
    new_password = parameter("/e2e/admin-password")
    require(new_password and new_password not in (data["old_e2e_password"], data["e2e_ssm_before"]),
            "E2E password was not rotated")
    state = terraform_state()
    generator = state.get(E2E_PASSWORD, {}).get("result")
    # Cognito does not return passwords: this compares SSM with Terraform's record.
    require(generator and generator == new_password and state.get(E2E_USER, {}).get("password") == generator,
            "E2E SSM value and Terraform's recorded Cognito password are not the same new generation")
    aws("cognito-idp", "admin-user-global-sign-out", "--user-pool-id", data["user_pool_id"],
        "--username", data["e2e_username"])
    require(cognito_enabled(data["user_pool_id"], data["e2e_username"]) is expected_sign_in(),
            "E2E user sign-in state changed during rotation")
    print("Old origin key deleted; E2E SSM matches the generation Terraform recorded for Cognito; global sign-out completed")
    print("Existing JWTs may remain usable at offline verifiers until expiry")
    if expected_sign_in():
        print("Post-deploy E2E must verify the new login")
    else:
        print("E2E admin login check NOT performed: the user is intentionally disabled (Enabled=false confirmed)")


def verify(receipt):
    data = json.loads(receipt.read_text())
    require(parameter("/basic-auth/password") == data["new_password"], "SSM password changed during deployment")
    require(parameter("/basic-auth/username") == data["username"], "SSM username changed during deployment")
    aws("cloudfront", "wait", "distribution-deployed", "--id", data["distribution"], timeout=600)
    verify_other_credentials(data)
    old_basic = {"Authorization": authorization(data["username"], data["old_password"])}
    old_cookie = {"Cookie": data["old_cookie"]}
    new_basic = {"Authorization": authorization(data["username"], data["new_password"])}
    # Edge propagation can lag publication. All negative and positive probes must
    # pass in the SAME attempt. 401 from an origin alone is not proof of the gate.
    for attempt in range(12):
        rejected = all(probe(data["url"] + path, headers)[0] == 401
                       for path in PROBE_PATHS for headers in ({}, old_basic, old_cookie))
        home_status, _ = probe(data["url"] + "/", new_basic)
        admin_status, issued_cookie = probe(data["url"] + "/admin/", new_basic)
        new_cookie = session_cookie(issued_cookie)
        cookie_status = 0
        if new_cookie and len(new_cookie.removeprefix("__Host-dev-access=")) == 48 and new_cookie != data["old_cookie"]:
            cookie_status, _ = probe(data["url"] + "/admin/", {"Cookie": new_cookie})
        api_status, _ = probe(data["url"] + "/api/posts", new_basic)
        if rejected and home_status == admin_status == cookie_status == api_status == 200:
            print("DEV rotation verified: distribution Deployed; old Basic/cookie rejected; new Basic/cookie accepted")
            return
        if attempt < 11:
            time.sleep(5)
    raise RotationError("DEV rotation verification failed; deploy the current SSM value and investigate, never restore exposed credentials")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("prepare", "capture-plan", "sync-e2e", "verify", "cleanup", "guard-plan"))
    parser.add_argument("--mode", choices=("normal", "rotation", "targeted"), default="normal")
    arguments = parser.parse_args()
    operation = arguments.operation
    if operation == "guard-plan":
        # Pure plan inspection for every DEV apply stage; no AWS access.
        guard_e2e_plan(json.load(sys.stdin), arguments.mode)
        print(f"E2E credential plan guard passed ({arguments.mode})")
        return
    if operation == "cleanup":
        (Path(os.environ["RUNNER_TEMP"]) / "dev-access-rotation.json").unlink(missing_ok=True)
        return
    receipt = context()
    if operation == "capture-plan":
        capture_plan(receipt, json.load(sys.stdin))
        return
    if operation == "sync-e2e":
        sync_e2e(receipt)
        return
    (prepare if operation == "prepare" else verify)(receipt)


if __name__ == "__main__":
    try:
        main()
    except RotationError as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
    except Exception:
        # SDK/JSON/key errors may carry a response containing credentials.
        print("Rotation failed; details suppressed to protect credentials", file=sys.stderr)
        sys.exit(1)
