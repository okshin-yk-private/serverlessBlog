from datetime import timedelta
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
import shutil
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("rotation", "scripts/rotate_dev_access.py")
rotation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rotation)


E2E_PREFLIGHT = {"e2e_username": "test-user", "user_pool_id": "test-pool", "e2e_ssm_before": "fixture-generation-b",
                 "e2e_ssm_version": 4, "e2e_ssm_key_id": "alias/fixture-key", "e2e_ssm_tier": "Advanced",
                 "e2e_resume": False}
DISABLED = {"DEV_E2E_ADMIN_SIGN_IN": "disabled"}
ENABLED = {"DEV_E2E_ADMIN_SIGN_IN": "enabled"}
# Fictitious approval generations ("<UTC issue time> <reason>") around the user's
# fictitious last change (2026-01-15): the first predates it, the others follow it.
APPROVAL_1 = "2026-01-01T00:00:00Z fixture-approval"
APPROVAL = "2026-02-01T00:00:00Z fixture-approval"
APPROVAL_3 = "2026-03-01T00:00:00Z fixture-approval"
USER_MODIFIED = "2026-01-15T00:00:00Z"


def approval_change(actions=("no-op",), before=APPROVAL_1, after=APPROVAL_1, unknown=None):
    """terraform_data approval entry; a None input means the resource is absent on that side."""
    return {"actions": list(actions),
            "before": None if before is None else {"input": before, "output": before},
            "after": None if after is None else {"input": after, "output": after},
            "after_unknown": unknown or {}}


def user_change(actions=("no-op",), before=None, after=None, unknown=None):
    base = {"username": "test-user", "user_pool_id": "test-pool", "enabled": False,
            "password": "fixture-generation-a", "temporary_password": None, "sub": "fixture-sub",
            "last_modified_date": USER_MODIFIED}
    return {"actions": list(actions), "before": {**base, **(before or {})},
            "after": {**base, **(after or {})}, "after_unknown": unknown or {}}


def ssm_change(name, value, actions=("no-op",), after=None, unknown=None):
    base = {"name": name, "type": "SecureString", "value": value, "key_id": "alias/fixture-key", "tier": "Advanced"}
    return {"actions": list(actions), "before": dict(base), "after": {**base, **(after or {})},
            "after_unknown": unknown or {}}


def e2e_changes(mode="normal"):
    """Plan entries for the five E2E resources; generation names are fictitious."""
    changes = {
        rotation.E2E_PASSWORD: {"actions": ["no-op"], "before": {"result": "fixture-generation-a"},
                                "after": {"result": "fixture-generation-a"}},
        rotation.E2E_USER: user_change(),
        rotation.E2E_MEMBERSHIP: {"actions": ["no-op"]},
        rotation.E2E_SSM_PASSWORD: ssm_change(rotation.E2E_SSM_NAME, "fixture-generation-b"),
        rotation.E2E_SSM_EMAIL: ssm_change("/serverless-blog/dev/e2e/admin-email", "test-user"),
    }
    if mode == "rotation":
        changes[rotation.E2E_PASSWORD] = {"actions": ["delete", "create"], "before": {"result": "fixture-generation-a"},
                                          "after": {}, "after_unknown": {"result": True}}
        changes[rotation.E2E_USER] = user_change(["update"], after={"password": None}, unknown={"password": True})
    return changes


def e2e_plan(mode="normal", approval=None, **overrides):
    changes = e2e_changes(mode)
    changes.update(overrides)
    if approval is not None:
        changes[rotation.E2E_SIGN_IN_APPROVAL] = approval
    return {"resource_changes": [{"address": address, "change": change}
                                 for address, change in changes.items() if change is not None]}


REENABLE = user_change(["update"], before={"enabled": False}, after={"enabled": True})
STAY_ENABLED = user_change(before={"enabled": True}, after={"enabled": True})


class RotationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        env = patch.dict(os.environ, DISABLED)
        env.start()
        self.addCleanup(env.stop)
        self.receipt = Path(self.temp.name) / "receipt.json"
        self.old_cookie = "__Host-dev-access=" + "a" * 64
        self.values = {"/basic-auth/username": "test-user", "/basic-auth/password": "old-test-value",
                       "/cdn/public-url": "https://dev.example.invalid", "/cdn/distribution-id": "TEST"}

    def prepare(self, probe=None, preflight=None):
        def aws(*args, payload=None):
            if args[:2] == ("ssm", "describe-parameters"):
                return {"Parameters": [{"Type": "SecureString", "KeyId": "alias/test-key", "Tier": "Advanced"}]}
            self.assertEqual(args, ("ssm", "put-parameter"))
            self.assertEqual(payload["Type"], "SecureString")
            self.assertEqual(payload["KeyId"], "alias/test-key")
            self.assertEqual(payload["Tier"], "Advanced")
            self.assertTrue(payload["Overwrite"])
            self.values["/basic-auth/password"] = payload["Value"]
            return {"Version": 2}
        with patch.object(rotation, "parameter", side_effect=lambda key: self.values[key]), \
             patch.object(rotation, "aws", side_effect=aws), \
             patch.object(rotation, "e2e_preflight", side_effect=preflight or (lambda: dict(E2E_PREFLIGHT))), \
             patch.object(rotation, "probe", side_effect=probe or (lambda *a: (200, self.old_cookie + "; Path=/; Secure"))):
            rotation.prepare(self.receipt)

    def test_prepare_preserves_username_and_writes_private_receipt(self):
        self.prepare()
        data = json.loads(self.receipt.read_text())
        self.assertEqual(stat.S_IMODE(self.receipt.stat().st_mode), 0o600)
        self.assertEqual(data["old_password"], "old-test-value")
        self.assertEqual(data["old_cookie"], self.old_cookie)
        self.assertNotEqual(data["new_password"], data["old_password"])
        self.assertGreaterEqual(len(data["new_password"]), 64)
        self.assertEqual(self.values["/basic-auth/password"], data["new_password"])
        self.assertEqual(self.values["/basic-auth/username"], "test-user")

    def test_drift_aborts_before_mutation_or_receipt(self):
        with self.assertRaises(rotation.RotationError):
            self.prepare(probe=lambda *a: (401, ""))
        self.assertFalse(self.receipt.exists())
        self.assertEqual(self.values["/basic-auth/password"], "old-test-value")

    def test_prepare_refuses_to_rotate_without_capturing_previous_session(self):
        with self.assertRaises(rotation.RotationError):
            self.prepare(probe=lambda *args: (200, ""))
        self.assertFalse(self.receipt.exists())
        self.assertEqual(self.values["/basic-auth/password"], "old-test-value")

    def test_duplicate_prepare_does_not_overwrite_receipt(self):
        self.prepare()
        original = self.receipt.read_text()
        with self.assertRaises(rotation.RotationError):
            self.prepare()
        self.assertEqual(self.receipt.read_text(), original)

    def test_rejects_http_or_credential_bearing_url(self):
        for url in ("http://dev.example.invalid", "https://u:p@dev.example.invalid", "https://dev.example.invalid/path"):
            self.values["/cdn/public-url"] = url
            with self.assertRaises(rotation.RotationError):
                self.prepare()
        self.assertFalse(self.receipt.exists())

    def verify(self, leaked_cookie=False, new_status=200):
        self.prepare()
        data = json.loads(self.receipt.read_text())
        current_auth = rotation.authorization(data["username"], data["new_password"])
        current_cookie = "__Host-dev-access=" + "b" * 48
        seen = []
        def probe(url, headers):
            seen.append((url, headers))
            if headers.get("Authorization") == current_auth or headers.get("Cookie") == current_cookie:
                return new_status, current_cookie + "; Path=/; Secure; HttpOnly; SameSite=Strict"
            if leaked_cookie and "Cookie" in headers:
                return 200, ""
            return 401, ""
        with patch.object(rotation, "parameter", side_effect=lambda key: self.values[key]), \
             patch.object(rotation, "aws", return_value={}) as aws, \
             patch.object(rotation, "verify_other_credentials"), \
             patch.object(rotation, "probe", side_effect=probe), patch.object(rotation.time, "sleep"):
            rotation.verify(self.receipt)
        aws.assert_called_once_with("cloudfront", "wait", "distribution-deployed", "--id", "TEST", timeout=600)
        return seen

    def test_verify_tests_every_behavior_and_both_new_credential_types(self):
        seen = self.verify()
        for path in rotation.PROBE_PATHS:
            self.assertGreaterEqual(sum(url.endswith(path) for url, _ in seen), 3)

    def test_old_cookie_acceptance_fails_even_when_new_basic_works(self):
        with self.assertRaises(rotation.RotationError):
            self.verify(leaked_cookie=True)

    def test_outage_is_not_successful_revocation(self):
        with self.assertRaises(rotation.RotationError):
            self.verify(new_status=503)

    def test_context_rejects_wrong_ref_and_wrong_account(self):
        with patch.dict(os.environ, {"GITHUB_ACTIONS": "true", "GITHUB_REF": "refs/heads/main"}), \
             patch.object(rotation, "aws") as aws:
            with self.assertRaises(rotation.RotationError):
                rotation.context()
            aws.assert_not_called()
        with patch.dict(os.environ, {"GITHUB_ACTIONS": "true", "GITHUB_REF": "refs/heads/develop"}), \
             patch.object(rotation, "aws", return_value={"Account": "wrong"}):
            with self.assertRaises(rotation.RotationError):
                rotation.context()

    def test_aws_uses_private_input_file_cleans_it_and_suppresses_error_body(self):
        input_paths = []
        def run(command, **kwargs):
            self.assertNotIn("test-sensitive-value", " ".join(command))
            path = Path(command[command.index("--cli-input-json") + 1].removeprefix("file://"))
            self.assertNotEqual(str(path), "/dev/stdin")
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(json.loads(path.read_text()), {"Value": "test-sensitive-value"})
            input_paths.append(path)
            return subprocess.CompletedProcess([], 1, stdout="secret-response", stderr="(AccessDeniedException) secret-error")
        with patch.object(rotation.subprocess, "run", side_effect=run):
            with self.assertRaises(rotation.RotationError) as raised:
                rotation.aws("ssm", "put-parameter", payload={"Value": "test-sensitive-value"})
            self.assertIn("ssm/put-parameter failed (AccessDeniedException)", str(raised.exception))
            self.assertNotIn("secret-", str(raised.exception))
        self.assertTrue(input_paths)
        self.assertFalse(any(path.exists() for path in input_paths))

    def test_redirects_never_forward_credentials(self):
        self.assertIsNone(rotation.NoRedirect().redirect_request(None, None, 302, "", {}, "https://other.invalid"))

    def plan(self, **overrides):
        plan = e2e_plan("rotation", **overrides)
        plan["resource_changes"] += [
            {"address": rotation.DEV_SESSION, "change": {"actions": ["delete", "create"]}},
            {"address": rotation.ORIGIN_KEY, "change": {"actions": ["delete", "create"], "before": {"id": "old-key-id"}}},
            {"address": rotation.ORIGIN_BINDING, "change": {"actions": ["delete", "create"]}},
        ]
        return plan

    def test_capture_requires_expected_replacements_and_preserves_private_mode(self):
        self.prepare()
        # SSM holds an externally written generation B; rotation moves forward from it.
        with patch.object(rotation, "parameter", return_value="fixture-generation-b"):
            rotation.capture_plan(self.receipt, self.plan())
        data = json.loads(self.receipt.read_text())
        self.assertEqual(data["old_api_key_id"], "old-key-id")
        self.assertEqual(data["old_e2e_password"], "fixture-generation-a")
        self.assertEqual(stat.S_IMODE(self.receipt.stat().st_mode), 0o600)

    def test_capture_rejects_user_replacement_or_unrelated_deletion(self):
        self.prepare()
        for address in (rotation.E2E_USER, "module.database.aws_dynamodb_table.main"):
            plan = self.plan()
            plan["resource_changes"] = [item for item in plan["resource_changes"] if item["address"] != address]
            plan["resource_changes"].append({"address": address, "change": {"actions": ["delete", "create"]}})
            with patch.object(rotation, "parameter", return_value="fixture-generation-b"), self.assertRaises(rotation.RotationError):
                rotation.capture_plan(self.receipt, plan)

    def test_capture_rejects_concurrent_ssm_change_and_other_user(self):
        self.prepare()
        with patch.object(rotation, "parameter", return_value="fixture-generation-c"), self.assertRaises(rotation.RotationError):
            rotation.capture_plan(self.receipt, self.plan())
        other = user_change(["update"], before={"username": "other-user"}, after={"username": "other-user", "password": None},
                            unknown={"password": True})
        with patch.object(rotation, "parameter", return_value="fixture-generation-b"), self.assertRaises(rotation.RotationError):
            rotation.capture_plan(self.receipt, self.plan(**{rotation.E2E_USER: other}))

    def test_capture_rejects_deleting_or_rewriting_the_existing_ssm_parameter(self):
        self.prepare()
        name = rotation.E2E_SSM_NAME
        for change in (ssm_change(name, "fixture-generation-b", ["delete", "create"], unknown={"value": True}),
                       ssm_change(name, "fixture-generation-b", ["update"], unknown={"value": True}),
                       ssm_change(name, "fixture-generation-b", ["update"], after={"type": "String"}),
                       ssm_change(name, "fixture-generation-b", ["update"], after={"tier": "Standard"})):
            with patch.object(rotation, "parameter", return_value="fixture-generation-b"), self.assertRaises(rotation.RotationError):
                rotation.capture_plan(self.receipt, self.plan(**{rotation.E2E_SSM_PASSWORD: change}))

    def verify_credentials(self, returncode=1, error="(NotFoundException)", password="fixture-generation-n",
                           generator="fixture-generation-n", user_password="fixture-generation-n", enabled=(False,)):
        data = {"old_api_key_id": "old-key-id", "old_e2e_password": "fixture-generation-a",
                "e2e_ssm_before": "fixture-generation-b", "user_pool_id": "pool", "e2e_username": "test-user"}
        state = {rotation.E2E_PASSWORD: {"result": generator}, rotation.E2E_USER: {"password": user_password}}
        with patch.dict(os.environ, {"DEV_E2E_ADMIN_SIGN_IN": "disabled"}), \
             patch.object(rotation.subprocess, "run", return_value=subprocess.CompletedProcess([], returncode, "", error)), \
             patch.object(rotation, "terraform_state", return_value=state), \
             patch.object(rotation, "cognito_enabled", side_effect=list(enabled)), \
             patch.object(rotation, "parameter", return_value=password), patch.object(rotation, "aws") as aws:
            rotation.verify_other_credentials(data)
        return aws

    def test_deleted_key_and_changed_password_are_required_before_signout(self):
        aws = self.verify_credentials()
        aws.assert_called_once()
        for kwargs in ({"error": "(AccessDeniedException)"}, {"returncode": 0, "error": ""},
                       # SSM still on the generator's old value or the external generation
                       {"password": "fixture-generation-a", "generator": "fixture-generation-a",
                        "user_password": "fixture-generation-a"},
                       {"password": "fixture-generation-b", "generator": "fixture-generation-b",
                        "user_password": "fixture-generation-b"},
                       # partial failure: SSM and Cognito on different generations
                       {"user_password": "fixture-generation-a"},
                       {"generator": "fixture-generation-m"}):
            with patch.object(rotation, "aws") as aws, self.assertRaises(rotation.RotationError):
                self.verify_credentials(**kwargs)
            aws.assert_not_called()

    def test_verify_requires_user_to_stay_disabled(self):
        with self.assertRaises(rotation.RotationError):
            self.verify_credentials(enabled=(True,))
        with self.assertRaises(rotation.RotationError):
            self.verify_credentials(enabled=(rotation.RotationError("unconfirmed"),))


class E2EPlanGuardTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, DISABLED)
        env.start()
        self.addCleanup(env.stop)

    def accept(self, plan, mode="normal"):
        rotation.guard_e2e_plan(plan, mode)

    def reject(self, plan, mode="normal"):
        with self.assertRaises(rotation.RotationError):
            rotation.guard_e2e_plan(plan, mode)

    def test_normal_apply_accepts_external_generation_and_disabling(self):
        self.accept(e2e_plan())
        self.accept(e2e_plan(**{rotation.E2E_USER: user_change(["update"], before={"enabled": True})}))

    def test_normal_apply_never_writes_an_older_generation(self):
        name = rotation.E2E_SSM_NAME
        for change in (ssm_change(name, "fixture-generation-b", ["update"], after={"value": "fixture-generation-a"}),
                       ssm_change(name, "fixture-generation-b", ["update"], after={"description": "changed"}),
                       ssm_change(name, "fixture-generation-b", ["delete", "create"]),
                       {"actions": ["create"], "before": None, "after": {"name": name, "type": "SecureString"}},
                       None):
            self.reject(e2e_plan(**{rotation.E2E_SSM_PASSWORD: change}))
        self.accept(e2e_plan(**{rotation.E2E_SSM_PASSWORD: ssm_change(
            name, "fixture-generation-b", ["update"], after={"tags": {"fixture": "tag"}})}))

    def test_normal_apply_never_writes_cognito_password(self):
        for change in (user_change(["update"], before={"password": "fixture-generation-b"}),
                       user_change(["update"], before={"password": None}),
                       user_change(["update"], after={"temporary_password": "fixture-temporary"}),
                       user_change(["delete", "create"]), user_change(["create"]),
                       user_change(["update"], before={"username": "other-user"})):
            self.reject(e2e_plan(**{rotation.E2E_USER: change}))

    def test_normal_apply_never_re_enables_or_regenerates(self):
        self.reject(e2e_plan(**{rotation.E2E_USER: user_change(["update"], after={"enabled": True})}))
        # An enabled user that would stay enabled contradicts the disabled intent.
        self.reject(e2e_plan(**{rotation.E2E_USER: user_change(before={"enabled": True}, after={"enabled": True})}))
        self.reject(e2e_plan(**{rotation.E2E_USER: user_change(["update"], after={"sub": "other-sub"})}))
        with patch.dict(os.environ, {"DEV_E2E_ADMIN_SIGN_IN": ""}):
            self.reject(e2e_plan())
        self.reject(e2e_plan(**{rotation.E2E_PASSWORD: e2e_changes("rotation")[rotation.E2E_PASSWORD]}))
        self.reject(e2e_plan(**{rotation.E2E_MEMBERSHIP: {"actions": ["delete"]}}))

    def test_unknown_or_ambiguous_target_is_rejected(self):
        plan = e2e_plan()
        plan["resource_changes"].append({"address": "module.auth.aws_cognito_user.e2e_admin[1]", "change": {"actions": ["no-op"]}})
        self.reject(plan)
        self.reject({"resource_changes": []})
        self.reject(e2e_plan(), mode="unknown")

    def test_targeted_plans_may_omit_but_never_change_e2e_resources(self):
        self.accept({"resource_changes": []}, "targeted")
        self.accept(e2e_plan(), "targeted")
        self.reject(e2e_plan(**{rotation.E2E_USER: user_change(["update"], before={"enabled": True})}), "targeted")

    def test_rotation_replaces_generator_and_updates_user_but_keeps_ssm(self):
        self.accept(e2e_plan("rotation"), "rotation")
        normal = e2e_changes()
        for address in (rotation.E2E_PASSWORD, rotation.E2E_USER):
            self.reject(e2e_plan("rotation", **{address: normal[address]}), "rotation")
        self.reject(e2e_plan("rotation", **{rotation.E2E_SSM_PASSWORD: ssm_change(
            rotation.E2E_SSM_NAME, "fixture-generation-b", ["delete", "create"], unknown={"value": True})}), "rotation")
        self.reject(e2e_plan("rotation", **{rotation.E2E_USER: user_change(
            ["update"], after={"password": None, "enabled": True}, unknown={"password": True})}), "rotation")
        self.reject(e2e_plan("rotation", **{rotation.E2E_USER: user_change(["delete", "create"])}), "rotation")

    def test_cli_guard_reports_without_values(self):
        for plan, mode, code in ((e2e_plan(), "normal", 0), (e2e_plan("rotation"), "normal", 1),
                                 (e2e_plan("rotation"), "rotation", 0)):
            result = subprocess.run(["python3", "scripts/rotate_dev_access.py", "guard-plan", "--mode", mode],
                                    input=json.dumps(plan), capture_output=True, text=True, env={**os.environ, **DISABLED})
            self.assertEqual(result.returncode, code, result.stderr)
            self.assertNotIn("fixture-generation", result.stdout + result.stderr)


class E2ESignInApprovalTests(unittest.TestCase):
    """disabled -> enabled needs a NEW reviewed approval in the same normal plan (fictitious values)."""

    def setUp(self):
        env = patch.dict(os.environ, ENABLED)
        env.start()
        self.addCleanup(env.stop)

    def accept(self, plan, mode="normal"):
        rotation.guard_e2e_plan(plan, mode)

    def reject(self, plan, mode="normal", message=None):
        with self.assertRaises(rotation.RotationError) as caught:
            rotation.guard_e2e_plan(plan, mode)
        if message:
            self.assertIn(message, str(caught.exception))

    def test_first_reviewed_transition_is_accepted_once(self):
        # First introduction of the approval, a changed approval value, or a replacement.
        for approval in (approval_change(["create"], before=None, after=APPROVAL),
                         approval_change(["update"], after=APPROVAL),
                         approval_change(["delete", "create"], after=APPROVAL),
                         approval_change(["create", "delete"], after=APPROVAL)):
            self.accept(e2e_plan(approval=approval, **{rotation.E2E_USER: REENABLE}))

    def test_re_enable_without_a_new_approval_is_refused(self):
        message = "needs a new reviewed sign-in approval"
        for approval in (None,  # absent from the plan
                         approval_change()):  # unchanged: already consumed by an earlier enable
            self.reject(e2e_plan(approval=approval, **{rotation.E2E_USER: REENABLE}), message=message)
        # Malformed, unknown or deleted records fail the ledger check before the enable check.
        for approval in (approval_change(["create"], before=None, after=None),
                         approval_change(["create"], before=None, after=""),
                         approval_change(["create"], before=None, after="fixture-approval-2"),  # no issue time
                         approval_change(["create"], before=None, after="2026-02-30T00:00:00Z fixture-approval"),
                         approval_change(["create"], before=None, after=APPROVAL, unknown={"input": True}),
                         approval_change(["update"], before=APPROVAL, after=APPROVAL),
                         approval_change(["update"], after=""),
                         approval_change(["update"], after="   "),
                         approval_change(["delete"], after=None)):
            self.reject(e2e_plan(approval=approval, **{rotation.E2E_USER: REENABLE}))
        # An unknown previous state counts as not enabled.
        unknown = user_change(["update"], before={"enabled": None}, after={"enabled": True})
        self.reject(e2e_plan(**{rotation.E2E_USER: unknown}), message=message)

    def test_approval_is_bound_to_the_user_state_it_was_issued_for(self):
        """Partial applies and record loss never let the same approval enable twice."""
        message = "issued after the user's last change"
        # Enabled, then interrupted before the record was saved; the user was then
        # disabled in an emergency (last change after the approval). Replanning from
        # the same configuration must not enable again, whether the record is missing
        # or still holds the previous generation.
        later = user_change(["update"], before={"enabled": False, "last_modified_date": "2026-02-02T00:00:00Z"},
                            after={"enabled": True, "last_modified_date": "2026-02-02T00:00:00Z"})
        for approval in (approval_change(["create"], before=None, after=APPROVAL),
                         approval_change(["update"], after=APPROVAL)):
            self.reject(e2e_plan(approval=approval, **{rotation.E2E_USER: later}), message=message)
        # A past approval recreated after its record was deleted is refused too.
        self.reject(e2e_plan(approval=approval_change(["create"], before=None, after=APPROVAL_1),
                             **{rotation.E2E_USER: later}), message=message)
        # A newly issued generation after the emergency is accepted ...
        self.accept(e2e_plan(approval=approval_change(["update"], before=APPROVAL, after=APPROVAL_3),
                             **{rotation.E2E_USER: later}))
        # ... but returning from generation 2 to generation 1 is not, enabled or not.
        for user in (later, STAY_ENABLED):
            self.reject(e2e_plan(approval=approval_change(["update"], before=APPROVAL, after=APPROVAL_1),
                                 **{rotation.E2E_USER: user}), message="newer issue time")
        # The user's last change must be known and zoned; the approval may not be post-dated.
        for modified in (None, "", "2026-01-15T00:00:00", "not-a-time"):
            user = user_change(["update"], before={"enabled": False, "last_modified_date": modified},
                               after={"enabled": True})
            self.reject(e2e_plan(approval=approval_change(["update"], after=APPROVAL),
                                 **{rotation.E2E_USER: user}), message=message)
        with patch.object(rotation, "utc_now", return_value=rotation.approval_issued_at(APPROVAL) -
                          timedelta(seconds=rotation.APPROVAL_CLOCK_SKEW_SECONDS + 1)):
            self.reject(e2e_plan(approval=approval_change(["update"], after=APPROVAL),
                                 **{rotation.E2E_USER: REENABLE}), message=message)
        with patch.object(rotation, "utc_now", return_value=rotation.approval_issued_at(APPROVAL)):
            self.accept(e2e_plan(approval=approval_change(["update"], after=APPROVAL),
                                 **{rotation.E2E_USER: REENABLE}))

    def test_an_existing_record_without_a_provable_previous_value_is_refused(self):
        """Updates and replacements need a known, valid, older previous value; only a true create has none."""
        def raw(actions, before, after=APPROVAL, unknown=None):
            return {"actions": list(actions), "before": before,
                    "after": None if after is None else {"input": after}, "after_unknown": unknown or {}}

        broken_before = (
            {"id": "fixture-id", "input": None, "output": None},          # Terraform's shape after a null input
            {"id": "fixture-id", "output": None},                         # input key missing
            {"id": "fixture-id", "input": None, "output": APPROVAL_3},    # newer output, input lost
            {"id": "fixture-id", "input": None, "output": APPROVAL},      # same value as the new input
            {"id": "fixture-id", "input": "fixture-approval-1", "output": "fixture-approval-1"},  # malformed
            {"id": "fixture-id", "input": APPROVAL_1, "output": APPROVAL_3},  # contradictory output
            {"id": "fixture-id", "input": APPROVAL_1, "output": None},        # output lost
            {"id": "fixture-id", "input": APPROVAL_1, "output": 7},           # wrong type
            {"id": "fixture-id", "input": 20260101},                          # wrong type
            None,                                                         # no previous state at all
            "fixture-approval",                                           # not an object
        )
        for actions in (["update"], ["delete", "create"], ["create", "delete"]):
            for before in broken_before:
                for user in (REENABLE, STAY_ENABLED):
                    self.reject(e2e_plan(approval=raw(actions, before), **{rotation.E2E_USER: user}),
                                message="previous E2E sign-in approval")
            # A known valid previous value with an unknown or missing new value is refused too.
            valid = {"id": "fixture-id", "input": APPROVAL_1, "output": APPROVAL_1}
            for after, unknown in ((None, None), (APPROVAL, {"input": True}), ("fixture-approval", None)):
                for user in (REENABLE, STAY_ENABLED):
                    self.reject(e2e_plan(approval=raw(actions, valid, after, unknown), **{rotation.E2E_USER: user}))
            # Past generation and same-value reuse stay refused.
            for after in (APPROVAL_1, "2025-12-31T00:00:00Z fixture-approval"):
                self.reject(e2e_plan(approval=raw(actions, valid, after), **{rotation.E2E_USER: REENABLE}),
                            message="newer issue time")
        # A create that still carries previous state is not a first record.
        self.reject(e2e_plan(approval=raw(["create"], {"id": "fixture-id", "input": APPROVAL_1, "output": APPROVAL_1}),
                             **{rotation.E2E_USER: REENABLE}), message="previous E2E sign-in approval")
        # Any other change shape fails closed.
        for actions in (["read"], ["forget"], [], None, ["update", "update"]):
            self.reject(e2e_plan(approval=raw(actions or [], {"id": "fixture-id", "input": APPROVAL_1},
                                              APPROVAL) | {"actions": actions},
                                 **{rotation.E2E_USER: REENABLE}))

    def test_real_terraform_data_shapes(self):
        """Shapes produced by `terraform show -json` for terraform_data (fictitious values)."""
        create = {"actions": ["create"], "before": None, "before_sensitive": False,
                  "after": {"input": APPROVAL, "triggers_replace": None}, "after_sensitive": {},
                  "after_unknown": {"id": True, "output": True}}
        old = {"id": "fixture-id", "input": APPROVAL_1, "output": APPROVAL_1, "triggers_replace": None}
        update = {"actions": ["update"], "before": old, "before_sensitive": {},
                  "after": {"id": "fixture-id", "input": APPROVAL, "triggers_replace": None},
                  "after_sensitive": {}, "after_unknown": {"output": True}}
        replace = {**update, "actions": ["delete", "create"], "replace_paths": [["triggers_replace"]],
                   "after": {"input": APPROVAL, "triggers_replace": None},
                   "after_unknown": {"id": True, "output": True}}
        null_input = {**update, "before": {"id": "fixture-id", "input": None, "output": None, "triggers_replace": None}}
        consumed = {"actions": ["no-op"], "before": dict(old, input=APPROVAL, output=APPROVAL),
                    "after": dict(old, input=APPROVAL, output=APPROVAL), "after_unknown": {}}
        for approval in (create, update, replace):
            self.accept(e2e_plan(approval=approval, **{rotation.E2E_USER: REENABLE}))
            self.accept(e2e_plan(approval=approval, **{rotation.E2E_USER: STAY_ENABLED}))
        self.reject(e2e_plan(approval=null_input, **{rotation.E2E_USER: REENABLE}),
                    message="previous E2E sign-in approval")
        # Steady state and the emergency stop keep their behaviour with the real no-op shape.
        self.accept(e2e_plan(approval=consumed, **{rotation.E2E_USER: STAY_ENABLED}))
        self.reject(e2e_plan(approval=consumed, **{rotation.E2E_USER: REENABLE}),
                    message="needs a new reviewed sign-in approval")
        with patch.dict(os.environ, DISABLED):
            self.accept(e2e_plan(approval=consumed,
                                 **{rotation.E2E_USER: user_change(["update"], before={"enabled": True})}))

    def test_the_approval_record_is_never_deleted(self):
        # Returning to disabled keeps the record; deleting it is refused in every mode.
        with patch.dict(os.environ, DISABLED):
            to_disabled = user_change(["update"], before={"enabled": True})
            self.accept(e2e_plan(approval=approval_change(), **{rotation.E2E_USER: to_disabled}))
            self.reject(e2e_plan(approval=approval_change(["delete"], after=None),
                                 **{rotation.E2E_USER: to_disabled}), message="must not be deleted")
        self.reject({"resource_changes": [{"address": rotation.E2E_SIGN_IN_APPROVAL,
                                           "change": approval_change(["delete"], after=None)}]}, "targeted")
        # Already enabled with the record missing: recording it changes nothing.
        self.accept(e2e_plan(approval=approval_change(["create"], before=None, after=APPROVAL_1),
                             **{rotation.E2E_USER: STAY_ENABLED}))

    def test_re_enable_must_be_the_only_change_in_its_plan(self):
        approval = approval_change(["update"], after=APPROVAL)
        extras = ({"address": "module.lambda.aws_lambda_function.fixture", "change": {"actions": ["update"]}},
                  {"address": "module.lambda.data.archive_file.fixture", "change": {"actions": ["read"]}},
                  {"address": "module.cdn.aws_iam_role.fixture", "change": {"actions": ["delete", "create"]}},
                  {"address": "aws_s3_bucket.fixture", "change": {"actions": ["create"]}})
        for extra in extras:
            plan = e2e_plan(approval=approval, **{rotation.E2E_USER: REENABLE})
            plan["resource_changes"].append(extra)
            with self.assertRaises(rotation.RotationError) as caught:
                rotation.guard_e2e_plan(plan, "normal")
            self.assertIn("only change besides its approval", str(caught.exception))
            self.assertIn(extra["address"], str(caught.exception))
            self.assertNotIn("fixture-generation", str(caught.exception))
            # The same changes stay allowed once enabled, and while disabling.
            steady = e2e_plan(approval=approval_change(), **{rotation.E2E_USER: STAY_ENABLED})
            steady["resource_changes"].append(extra)
            self.accept(steady)
            with patch.dict(os.environ, DISABLED):
                disabling = e2e_plan(approval=approval_change(),
                                     **{rotation.E2E_USER: user_change(["update"], before={"enabled": True})})
                disabling["resource_changes"].append(extra)
                self.accept(disabling)
        # No-op neighbours are fine; an E2E parameter tag update alongside the enable is not.
        plan = e2e_plan(approval=approval, **{rotation.E2E_USER: REENABLE})
        plan["resource_changes"].append({"address": "module.lambda.aws_lambda_function.fixture",
                                         "change": {"actions": ["no-op"]}})
        self.accept(plan)
        tagged = ssm_change("/serverless-blog/dev/e2e/admin-email", "test-user", ["update"],
                            after={"tags": {"fixture": "tag"}})
        self.reject(e2e_plan(approval=approval, **{rotation.E2E_USER: REENABLE, rotation.E2E_SSM_EMAIL: tagged}),
                    message="only change besides its approval")
        # Attributes left unknown on the user are refused during the enable.
        unknown = user_change(["update"], before={"enabled": False}, after={"enabled": True},
                              unknown={"attributes": True})
        self.reject(e2e_plan(approval=approval, **{rotation.E2E_USER: unknown}))

    def test_emergency_disable_is_not_undone_by_a_later_deploy(self):
        # Applied once (approval recorded), then disabled outside Terraform: the
        # next normal plan shows false -> true with the unchanged approval.
        self.reject(e2e_plan(approval=approval_change(before=APPROVAL, after=APPROVAL),
                             **{rotation.E2E_USER: REENABLE}))

    def test_enabled_stays_enabled_without_an_approval(self):
        for approval in (None, approval_change(), approval_change(["update"], after=APPROVAL)):
            self.accept(e2e_plan(approval=approval, **{rotation.E2E_USER: STAY_ENABLED}))

    def test_intended_state_must_match_the_workflow_mode(self):
        # enabled mode never keeps or moves the user to disabled ...
        self.reject(e2e_plan(approval=approval_change(["update"], after=APPROVAL)))
        self.reject(e2e_plan(**{rotation.E2E_USER: user_change(["update"], before={"enabled": True})}))
        # ... and disabled mode never enables, even with a new approval.
        with patch.dict(os.environ, DISABLED):
            self.reject(e2e_plan(approval=approval_change(["update"], after=APPROVAL),
                                 **{rotation.E2E_USER: REENABLE}))
            self.reject(e2e_plan(**{rotation.E2E_USER: STAY_ENABLED}))
            # Returning to disabled needs no approval and keeps the credentials.
            self.accept(e2e_plan(approval=approval_change(),
                                 **{rotation.E2E_USER: user_change(["update"], before={"enabled": True})}))
        for mode in ("", "Enabled", "true"):
            with patch.dict(os.environ, {"DEV_E2E_ADMIN_SIGN_IN": mode}):
                self.reject(e2e_plan(approval=approval_change(["update"], after=APPROVAL),
                                     **{rotation.E2E_USER: REENABLE}))

    def test_re_enable_never_writes_credentials_or_changes_the_target(self):
        approval = approval_change(["update"], after=APPROVAL)
        for user in (user_change(["update"], before={"enabled": False}, after={"enabled": True, "password": "fixture-generation-c"}),
                     user_change(["update"], before={"enabled": False, "password": "fixture-generation-b"}, after={"enabled": True}),
                     user_change(["update"], before={"enabled": False}, after={"enabled": True, "temporary_password": "fixture-temporary"}),
                     user_change(["update"], before={"enabled": False}, after={"enabled": True, "username": "other-user"}),
                     user_change(["update"], before={"enabled": False}, after={"enabled": True, "sub": "other-sub"}),
                     user_change(["update"], before={"enabled": False}, after={"enabled": True, "user_pool_id": "other-pool"}),
                     user_change(["delete", "create"], before={"enabled": False}, after={"enabled": True}),
                     user_change(["create"], before={"enabled": False}, after={"enabled": True})):
            self.reject(e2e_plan(approval=approval, **{rotation.E2E_USER: user}))
        self.reject(e2e_plan(approval=approval, **{rotation.E2E_USER: REENABLE,
                                                   rotation.E2E_PASSWORD: e2e_changes("rotation")[rotation.E2E_PASSWORD]}))
        self.reject(e2e_plan(approval=approval, **{rotation.E2E_USER: REENABLE, rotation.E2E_SSM_PASSWORD: ssm_change(
            rotation.E2E_SSM_NAME, "fixture-generation-b", ["update"], after={"value": "fixture-generation-a"})}))
        self.reject(e2e_plan(approval=approval, **{rotation.E2E_USER: REENABLE,
                                                   rotation.E2E_MEMBERSHIP: {"actions": ["delete", "create"]}}))
        self.reject(e2e_plan(approval=approval, **{rotation.E2E_USER: REENABLE, rotation.E2E_SSM_EMAIL: None}))

    def test_ambiguous_approval_addresses_are_refused(self):
        plan = e2e_plan(approval=approval_change(["update"], after=APPROVAL), **{rotation.E2E_USER: REENABLE})
        for extra in ("terraform_data.e2e_admin_sign_in_approval[0]", rotation.E2E_SIGN_IN_APPROVAL):
            ambiguous = json.loads(json.dumps(plan))
            ambiguous["resource_changes"].append({"address": extra, "change": approval_change(["update"], after=APPROVAL)})
            self.reject(ambiguous, message="target is ambiguous")

    def test_rotation_and_targeted_plans_never_enable_or_record_an_approval(self):
        new = approval_change(["update"], after=APPROVAL)
        rotated = user_change(["update"], before={"enabled": True}, after={"enabled": True, "password": None},
                              unknown={"password": True})
        self.accept(e2e_plan("rotation", approval=approval_change(), **{rotation.E2E_USER: rotated}), "rotation")
        self.reject(e2e_plan("rotation", approval=new, **{rotation.E2E_USER: rotated}), "rotation",
                    message="Only a normal deploy may record")
        self.reject(e2e_plan("rotation", approval=new, **{rotation.E2E_USER: user_change(
            ["update"], before={"enabled": False}, after={"enabled": True, "password": None},
            unknown={"password": True})}), "rotation")
        self.accept({"resource_changes": [{"address": rotation.E2E_SIGN_IN_APPROVAL, "change": approval_change()}]},
                    "targeted")
        self.reject({"resource_changes": [{"address": rotation.E2E_SIGN_IN_APPROVAL, "change": new}]}, "targeted")

    def test_cli_guard_reports_the_refusal_without_values(self):
        for approval, code in ((approval_change(["update"], after=APPROVAL), 0), (approval_change(), 1)):
            result = subprocess.run(["python3", "scripts/rotate_dev_access.py", "guard-plan", "--mode", "normal"],
                                    input=json.dumps(e2e_plan(approval=approval, **{rotation.E2E_USER: REENABLE})),
                                    capture_output=True, text=True, env={**os.environ, **ENABLED})
            self.assertEqual(result.returncode, code, result.stderr)
            self.assertNotIn("fixture-generation", result.stdout + result.stderr)


class PreflightTests(unittest.TestCase):
    def state(self, **overrides):
        state = {
            rotation.E2E_PASSWORD: {"result": "fixture-generation-a"},
            rotation.E2E_USER: {"username": "test-user", "user_pool_id": "test-pool", "password": "fixture-generation-a"},
            rotation.E2E_MEMBERSHIP: {}, rotation.E2E_SSM_PASSWORD: {"value": "fixture-generation-b"},
            rotation.E2E_SSM_EMAIL: {"value": "test-user"}, rotation.USER_POOL: {"id": "test-pool"},
        }
        for address, values in overrides.items():
            if values is None:
                state.pop(address)
            else:
                state[address] = {**state[address], **values}
        return state

    def run_preflight(self, state, enabled=False, mode="disabled", values=None, ssm=None):
        params = {"/e2e/admin-email": "test-user", "/cognito/user-pool-id": "test-pool", **(values or {})}
        parameter = {"value": "fixture-generation-b", "version": 4, "key_id": "alias/fixture-key", "tier": "Advanced"}
        def e2e_parameter():
            if isinstance(ssm, Exception):
                raise ssm
            return {**parameter, **(ssm or {})}
        with patch.dict(os.environ, {"DEV_E2E_ADMIN_SIGN_IN": mode}), \
             patch.object(rotation, "terraform_state", return_value=state), \
             patch.object(rotation, "parameter", side_effect=lambda key: params[key]), \
             patch.object(rotation, "e2e_parameter", side_effect=e2e_parameter), \
             patch.object(rotation, "aws", return_value={"Enabled": enabled}):
            return rotation.e2e_preflight()

    def test_preflight_accepts_external_generation_without_restoring_it(self):
        self.assertEqual(self.run_preflight(self.state()), E2E_PREFLIGHT)

    def test_interrupted_rotation_with_unpublished_generator_resumes_forward(self):
        # Generator C replaced, Cognito update not applied, SSM still B.
        result = self.run_preflight(self.state(**{rotation.E2E_PASSWORD: {"result": "fixture-generation-c"}}))
        self.assertTrue(result["e2e_resume"])

    def test_preflight_stops_on_unknown_target_or_unexpected_state(self):
        missing = rotation.RotationError("E2E password parameter is missing")
        for state, kwargs in ((self.state(**{rotation.E2E_USER: None}), {}),
                              (self.state(**{rotation.E2E_USER: {"username": "other-user"}}), {}),
                              (self.state(), {"values": {"/cognito/user-pool-id": "other-pool"}}),
                              (self.state(**{rotation.E2E_USER: {"password": None}}), {}),
                              # generator already published to SSM but Cognito record differs
                              (self.state(**{rotation.E2E_PASSWORD: {"result": "fixture-generation-b"}}), {}),
                              (self.state(), {"enabled": True}),
                              (self.state(), {"enabled": "unknown"}),
                              (self.state(), {"mode": ""}),
                              (self.state(), {"ssm": missing})):
            with self.assertRaises(rotation.RotationError):
                self.run_preflight(state, **kwargs)

    def test_enabled_mode_rotates_only_a_live_enabled_user(self):
        self.assertEqual(self.run_preflight(self.state(), enabled=True, mode="enabled"), E2E_PREFLIGHT)
        # Disabled outside Terraform (e.g. an emergency stop): stop before any write.
        with self.assertRaises(rotation.RotationError):
            self.run_preflight(self.state(), enabled=False, mode="enabled")

    def test_e2e_parameter_requires_one_secure_string_with_key_and_tier(self):
        good = {"Type": "SecureString", "KeyId": "alias/fixture-key", "Tier": "Advanced"}
        for metadata in ([], [good, good], [{**good, "Type": "String"}], [{**good, "KeyId": ""}],
                         [{**good, "Tier": "Unknown"}]):
            def aws(*args, payload=None):
                if args[1] == "describe-parameters":
                    return {"Parameters": metadata}
                return {"Parameter": {"Value": "fixture-generation-b", "Version": 4}}
            with patch.object(rotation, "aws", side_effect=aws), self.assertRaises(rotation.RotationError):
                rotation.e2e_parameter()

    def test_failed_preflight_stops_before_basic_password_or_receipt(self):
        tests = RotationTests("test_drift_aborts_before_mutation_or_receipt")
        tests.setUp()
        def failed():
            raise rotation.RotationError("E2E target is unknown")
        with self.assertRaises(rotation.RotationError):
            tests.prepare(preflight=failed)
        self.assertFalse(tests.receipt.exists())
        self.assertEqual(tests.values["/basic-auth/password"], "old-test-value")
        tests.doCleanups()

    def test_state_read_refuses_the_terraform_wrapper(self):
        with patch.object(rotation.shutil, "which", return_value="/fixture/terraform-bin"), \
             patch.object(rotation.subprocess, "run") as run, self.assertRaises(rotation.RotationError):
            rotation.terraform_state()
        run.assert_not_called()


class SyncTests(unittest.TestCase):
    """sync-e2e overwrites the same SSM parameter only after Cognito's update applied."""

    def run_sync(self, generator="fixture-generation-n", recorded="fixture-generation-n", current=None,
                 written=None, receipt=None):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "receipt.json"
            path.write_text(json.dumps({**E2E_PREFLIGHT, "old_e2e_password": "fixture-generation-a", **(receipt or {})}))
            state = {rotation.E2E_PASSWORD: {"result": generator}, rotation.E2E_USER: {"password": recorded}}
            before = {"value": "fixture-generation-b", "version": 4, "key_id": "alias/fixture-key", "tier": "Advanced",
                      **(current or {})}
            after = {**before, "value": generator, "version": 5, **(written or {})}
            puts = []
            def aws(*args, payload=None):
                self.assertEqual(args, ("ssm", "put-parameter"))
                puts.append(payload)
                return {"Version": 5}
            reads = iter([before, after])
            try:
                with patch.object(rotation, "terraform_state", return_value=state), \
                     patch.object(rotation, "e2e_parameter", side_effect=lambda: next(reads)), \
                     patch.object(rotation, "aws", side_effect=aws):
                    rotation.sync_e2e(path)
            finally:
                self.puts = puts

    def test_overwrites_existing_secure_string_with_same_key_and_tier(self):
        self.run_sync()
        self.assertEqual(self.puts, [{"Name": rotation.E2E_SSM_NAME, "Value": "fixture-generation-n",
                                      "Type": "SecureString", "Overwrite": True,
                                      "KeyId": "alias/fixture-key", "Tier": "Advanced"}])

    def test_refuses_to_write_without_a_confirmed_new_generation(self):
        for kwargs in ({"recorded": "fixture-generation-a"},           # Cognito update not applied
                       {"generator": "fixture-generation-a", "recorded": "fixture-generation-a"},  # not replaced
                       {"generator": "fixture-generation-b", "recorded": "fixture-generation-b"},  # external value
                       {"current": {"version": 5}},                    # concurrent writer
                       {"current": {"value": "fixture-generation-x"}},
                       {"current": {"key_id": "alias/other-key"}},
                       {"current": {"tier": "Standard"}},
                       {"receipt": {"e2e_ssm_version": None}}):
            with self.assertRaises(rotation.RotationError):
                self.run_sync(**kwargs)
            self.assertEqual(self.puts, [], kwargs)

    def test_readback_mismatch_is_not_success(self):
        for written in ({"value": "fixture-generation-b"}, {"version": 6}, {"tier": "Standard"}):
            with self.assertRaises(rotation.RotationError):
                self.run_sync(written=written)
            self.assertEqual(len(self.puts), 1)


FLOW_TERRAFORM = r"""#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
state_dir = Path(os.environ["FLOW_STATE"])
chdir = sys.argv[1]
assert chdir.startswith("-chdir="), sys.argv
if not os.path.isdir(chdir.split("=", 1)[1]):
    # Same failure as Terraform: the -chdir directory is resolved against the cwd.
    print("Error: Invalid -chdir option: chdir directory does not exist", file=sys.stderr)
    sys.exit(1)
args = sys.argv[2:]
with open(state_dir / "terraform-calls", "a") as log:
    log.write(json.dumps(args[:1]) + "\n")
applied = (state_dir / "applied").exists()
if args[0] == "plan":
    Path(args[-1].split("=", 1)[1]).touch()
elif args[0] == "show" and len(args) == 3:
    print((state_dir / "plan.json").read_text())
elif args[0] == "show":
    generator = "fixture-generation-n" if applied else "fixture-generation-a"
    auth = [
        {"address": "module.auth.random_password.e2e_admin[0]", "values": {"result": generator}},
        {"address": "module.auth.aws_cognito_user.e2e_admin[0]",
         "values": {"username": "test-user", "user_pool_id": "test-pool", "password": generator}},
    ]
    print(json.dumps({"values": {"root_module": {"child_modules": [{"resources": auth}]}}}))
elif args[0] == "apply":
    if os.environ.get("FLOW_FAIL_APPLY") == "true":
        sys.exit(1)
    (state_dir / "applied").touch()
"""

FLOW_AWS = r"""#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
state_dir = Path(os.environ["FLOW_STATE"])
store = state_dir / "ssm.json"
ssm = json.loads(store.read_text())
args = sys.argv[1:]
service, operation = args[0], args[1]
if (service, operation) == ("sts", "get-caller-identity"):
    print(json.dumps({"Account": os.environ["FLOW_ACCOUNT"]}))
elif (service, operation) == ("ssm", "get-parameter"):
    name = args[args.index("--name") + 1]
    print(json.dumps({"Parameter": ssm[name]}))
elif (service, operation) == ("ssm", "describe-parameters"):
    name = args[args.index("--parameter-filters") + 1].rsplit("=", 1)[1]
    found = [{"Name": name, "Type": "SecureString", "KeyId": "alias/fixture-key", "Tier": "Advanced"}] if name in ssm else []
    print(json.dumps({"Parameters": found}))
elif (service, operation) == ("ssm", "put-parameter"):
    payload = json.loads(Path(args[args.index("--cli-input-json") + 1].removeprefix("file://")).read_text())
    with open(state_dir / "puts", "a") as log:
        log.write(json.dumps(payload) + "\n")
    current = ssm[payload["Name"]]
    ssm[payload["Name"]] = {"Value": payload["Value"], "Version": current["Version"] + 1}
    store.write_text(json.dumps(ssm))
    print(json.dumps({"Version": current["Version"] + 1}))
else:
    print(json.dumps({"unexpected": args}), file=sys.stderr)
    sys.exit(2)
"""


class RotationFlowTests(unittest.TestCase):
    """Real deploy script and rotate_dev_access.py with fictitious terraform/aws CLIs.

    The Deploy workflow runs the script from terraform/environments/dev; operators
    may run it from the repository root. Both must sync the existing SSM parameter
    exactly once, and only after the final apply succeeded.
    """

    def run_flow(self, cwd="dev", fail_apply=False, rotation_script="scripts/rotate_dev_access.py"):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "repo"
            (root / "scripts/ci").mkdir(parents=True)
            (root / "terraform/environments/dev").mkdir(parents=True)
            bin_dir, runner, state = Path(directory) / "bin", Path(directory) / "runner", Path(directory) / "state"
            for path in (bin_dir, runner, state):
                path.mkdir()
            for script in ("deploy_passkey_infrastructure.sh", "ci/check_backup_plan.py", "ci/summarize_plan.py"):
                shutil.copyfile(Path("scripts") / script, root / "scripts" / script)
            shutil.copyfile(rotation_script, root / "scripts/rotate_dev_access.py")
            (root / "scripts/configure_passkey_mfa.py").write_text(
                "import sys\n"
                "if '--inspect-tier' in sys.argv or '--inspect-mfa' in sys.argv: print('false')\n"
                "if '--check-plan' in sys.argv: sys.stdin.read(); print('ready')\n"
            )
            for name, body in (("terraform", FLOW_TERRAFORM), ("aws", FLOW_AWS)):
                (bin_dir / name).write_text(body)
                (bin_dir / name).chmod(0o700)
            plan = RotationTests.plan(None)
            plan["format_version"] = "1.2"
            (state / "plan.json").write_text(json.dumps(plan))
            (state / "ssm.json").write_text(json.dumps({
                rotation.E2E_SSM_NAME: {"Value": "fixture-generation-b", "Version": 4},
                rotation.PREFIX + "/e2e/admin-email": {"Value": "test-user", "Version": 1},
            }))
            receipt = runner / "dev-access-rotation.json"
            receipt.write_text(json.dumps({**E2E_PREFLIGHT, "username": "test-user"}))
            receipt.chmod(0o600)
            result = subprocess.run(
                ["bash", str(root / "scripts/deploy_passkey_infrastructure.sh"), "dev"],
                cwd=root / "terraform/environments/dev" if cwd == "dev" else root,
                env={"PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}", "HOME": directory,
                     "ROTATE_DEV_ACCESS": "true", "DEV_E2E_ADMIN_SIGN_IN": "disabled",
                     "GITHUB_ACTIONS": "true", "GITHUB_REF": "refs/heads/develop",
                     "RUNNER_TEMP": str(runner), "FLOW_STATE": str(state), "FLOW_ACCOUNT": rotation.DEV_ACCOUNT,
                     "FLOW_FAIL_APPLY": str(fail_apply).lower()},
                stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)
            puts = [json.loads(line) for line in (state / "puts").read_text().splitlines()] \
                if (state / "puts").exists() else []
            calls = [json.loads(line)[0] for line in (state / "terraform-calls").read_text().splitlines()]
            self.assertNotIn("fixture-generation", result.stdout + result.stderr)
            return result, puts, calls

    def test_sync_writes_existing_parameter_once_from_any_working_directory(self):
        for cwd in ("dev", "root"):
            result, puts, calls = self.run_flow(cwd)
            self.assertEqual(result.returncode, 0, f"{cwd}: {result.stderr}")
            self.assertEqual(puts, [{"Name": rotation.E2E_SSM_NAME, "Value": "fixture-generation-n",
                                     "Type": "SecureString", "Overwrite": True,
                                     "KeyId": "alias/fixture-key", "Tier": "Advanced"}], cwd)
            # sync-e2e reads state only after the apply.
            self.assertLess(calls.index("apply"), len(calls) - 1 - calls[::-1].index("show"), cwd)

    def test_failed_apply_never_writes_the_parameter(self):
        for cwd in ("dev", "root"):
            result, puts, calls = self.run_flow(cwd, fail_apply=True)
            self.assertNotEqual(result.returncode, 0, cwd)
            self.assertEqual(puts, [], cwd)
            self.assertIn("apply", calls, cwd)


class DeploymentOutputTests(unittest.TestCase):
    def run_helper(self, rotate=False, fail="", target="dev", upgrade=False):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "scripts/ci").mkdir(parents=True)
            (root / "terraform/environments" / target).mkdir(parents=True)
            (root / "bin").mkdir()
            for script in ("deploy_passkey_infrastructure.sh", "ci/check_backup_plan.py", "ci/summarize_plan.py"):
                shutil.copyfile(Path("scripts") / script, root / "scripts" / script)
            (root / "scripts/configure_passkey_mfa.py").write_text(
                "import sys\n"
                f"if '--inspect-tier' in sys.argv: print('{str(upgrade).lower()}')\n"
                "if '--inspect-mfa' in sys.argv: print('false')\n"
                "if '--check-sms-recovery-plan' in sys.argv: sys.stdin.read(); print('recover')\n"
                "if '--check-plan' in sys.argv: sys.stdin.read(); print('ready')\n"
            )
            (root / "scripts/rotate_dev_access.py").write_text("import sys\nsys.stdin.read()\n")
            fake = root / "bin/terraform"
            fake.write_text('''#!/usr/bin/env python3
import json, os, sys
with open(os.environ['COMMAND_LOG'], 'a') as f: f.write(json.dumps(sys.argv[1:]) + '\\n')
operation = sys.argv[2]
if operation == 'show':
 assert os.fstat(1).st_mode & 0o777 == 0o600
 assert os.stat(os.path.dirname(sys.argv[-1])).st_mode & 0o777 == 0o700
 print(json.dumps({'format_version':'1.2','resource_changes':[], 'secret':'CANARY-UNMARKED-CREDENTIAL'}))
else:
 if operation == 'apply': assert not os.path.exists(os.path.join(os.path.dirname(sys.argv[-1]), 'plan.json'))
 print('CANARY-UNMARKED-CREDENTIAL')
print('CANARY-UNMARKED-CREDENTIAL', file=sys.stderr)
if operation == os.environ.get('FAIL_OPERATION'): sys.exit(42)
''')
            fake.chmod(0o700)
            log = root / "commands"
            result = subprocess.run(["bash", str(root / "scripts/deploy_passkey_infrastructure.sh"), target],
                env={**os.environ, "PATH": str(root / "bin") + os.pathsep + os.environ["PATH"],
                     "ROTATE_DEV_ACCESS": str(rotate).lower(), "COMMAND_LOG": str(log), "FAIL_OPERATION": fail},
                capture_output=True, text=True)
            commands = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
            for command in commands:
                if command[1] == "plan":
                    self.assertFalse(Path(command[-1].split("=", 1)[1]).parent.exists())
            self.assertNotIn("CANARY-UNMARKED-CREDENTIAL", result.stdout + result.stderr)
            return result, commands

    def timings(self, result):
        events = [json.loads(line) for line in result.stderr.splitlines() if line.startswith("{")]
        for event in events:
            self.assertEqual(set(event), {"event", "phase", "durationMs", "status"})
            self.assertEqual(event["event"], "terraform-deploy-phase")
            self.assertIsInstance(event["durationMs"], int)
            self.assertGreaterEqual(event["durationMs"], 0)
        return events

    def test_normal_deploy_suppresses_provider_values_and_does_not_rotate(self):
        result, commands = self.run_helper()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(any(arg.startswith('-replace=') for command in commands for arg in command))

        events = self.timings(result)
        self.assertEqual([e["phase"] for e in events], [
            "inspect-tier", "inspect-mfa", "final-plan", "final-show", "final-backup-check",
            "final-e2e-check", "final-mfa-check", "final-summary", "final-apply", "verify-mfa",
        ])
        self.assertTrue(all(e["status"] == "succeeded" for e in events))

    def test_failed_rotation_apply_never_syncs_ssm(self):
        result, _ = self.run_helper(rotate=True, fail="apply")
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("final-e2e-sync", [e["phase"] for e in self.timings(result)])

    def test_upgrade_is_distinct_and_timing_does_not_corrupt_tier_result(self):
        result, _ = self.run_helper(target="prd", upgrade=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        phases = [e["phase"] for e in self.timings(result)]
        self.assertEqual(phases[:3], ["require-production-mfa", "inspect-tier", "tier-upgrade-plan"])
        self.assertEqual([p for p in phases if p.endswith("-show")], ["tier-upgrade-show", "final-show"])
        self.assertLess(phases.index("tier-upgrade-apply"), phases.index("configure-mfa"))
        self.assertEqual(phases[-2:], ["final-apply", "verify-mfa"])

    def test_rotation_replaces_only_credentials_in_final_plan(self):
        result, commands = self.run_helper(rotate=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sum(c[1] == "show" for c in commands), 1)
        phases = [e["phase"] for e in self.timings(result)]
        self.assertIn("final-rotation-capture", phases)
        # The existing SSM parameter is overwritten only after the final apply.
        self.assertEqual(phases[phases.index("final-apply") + 1], "final-e2e-sync")
        replaced = [command for command in commands if any(arg.startswith('-replace=') for arg in command)]
        self.assertEqual(len(replaced), 1)
        self.assertEqual({arg for arg in replaced[0] if arg.startswith('-replace=')},
                         {'-replace=' + rotation.E2E_PASSWORD, '-replace=' + rotation.ORIGIN_KEY})

    def test_failures_are_fatal_without_leaking_diagnostics(self):
        for target, operation, phase in (
            ("dev", "plan", "sms-recovery-plan"),
            ("dev", "show", "sms-recovery-show"),
            ("dev", "apply", "sms-recovery-apply"),
            ("prd", "plan", "final-plan"),
            ("prd", "show", "final-show"),
            ("prd", "apply", "final-apply"),
        ):
            result, commands = self.run_helper(fail=operation, target=target, upgrade=(target == "dev"))
            self.assertEqual(result.returncode, 42, result.stderr)
            last = self.timings(result)[-1]
            self.assertEqual(last["phase"], phase)
            self.assertEqual(last["status"], "failed")
            self.assertEqual(commands[-1][1], operation)

    def test_production_rotation_aborts_before_terraform(self):
        result, commands = self.run_helper(rotate=True, target="prd")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(commands, [])


if __name__ == "__main__":
    unittest.main()
