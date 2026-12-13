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


def user_change(actions=("no-op",), before=None, after=None, unknown=None):
    base = {"username": "test-user", "user_pool_id": "test-pool", "enabled": False,
            "password": "fixture-generation-a", "temporary_password": None, "sub": "fixture-sub"}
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


def e2e_plan(mode="normal", **overrides):
    changes = e2e_changes(mode)
    changes.update(overrides)
    return {"resource_changes": [{"address": address, "change": change}
                                 for address, change in changes.items() if change is not None]}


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
