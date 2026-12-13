"""Exercise the DEV workflow shell and real guards with only local, invented inputs."""

import base64
import copy
import hashlib
import json
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[2]
ACCOUNT = "1" * 12
CANARY = "PRIVATE-FIXTURE"
ZIP = b"fixture archive bytes"
SHA = base64.b64encode(hashlib.sha256(ZIP).digest()).decode()
OLD = base64.b64encode(hashlib.sha256(b"old").digest()).decode()
RULES = runpy.run_path(str(ROOT / "scripts/ci/check_dev_routine_plan.py"))
FUNCTIONS = RULES["FUNCTIONS"]


def resource(address, value, actions=None):
    module, _, resource_name = address.rpartition(".")
    module, _, kind = module.rpartition(".")
    data = module.endswith(".data")
    return {
        "address": address, "type": kind, "name": resource_name,
        "module_address": module.removesuffix(".data"), "mode": "data" if data else "managed",
        "provider_name": RULES["PROVIDERS"][kind.split("_")[0]],
        "change": {"actions": actions or ["no-op"], "before": value,
                   "after": copy.deepcopy(value), "after_unknown": {}},
    }


def function(key="create_post"):
    name, binary = FUNCTIONS[key]
    item = resource("module.lambda.aws_lambda_function." + key, {
        "function_name": name, "id": name,
        "arn": f"arn:aws:lambda:ap-northeast-1:{ACCOUNT}:function:{name}",
        "region": "ap-northeast-1", "handler": "bootstrap", "package_type": "Zip",
        "architectures": ["arm64"], "runtime": "provided.al2023", "publish": False,
        "filename": f"../../modules/lambda/.terraform/tmp/{binary}.zip",
        "source_code_hash": OLD, "code_sha256": OLD, "last_modified": "previous",
        "environment": [{"variables": {"TEST": CANARY}}], "tags": {"Environment": "dev"},
        "timeout": 30, "role": "fixture", "version": "$LATEST",
    }, ["update"])
    change = item["change"]
    change["after"]["source_code_hash"] = SHA
    change["after_unknown"] = {"environment": [{"variables": {}}], "tags": {}}
    return item


def plan():
    param = {"name": "fixture", "type": "SecureString", "value": CANARY}
    return {"format_version": "1.2", "complete": True, "errored": False, "resource_changes": [
        resource("aws_iam_role.legacy_cognito_sms", {"id": "a"}),
        resource("aws_iam_role_policy.legacy_cognito_sms", {"id": "b"}),
        resource("module.auth.aws_cognito_user_pool.main", {"mfa_configuration": "ON"}),
        resource("module.auth.random_password.e2e_admin[0]", {"result": CANARY}),
        resource("module.auth.aws_cognito_user.e2e_admin[0]", {
            "sub": "fixture", "username": "user", "user_pool_id": "test",
            "enabled": True, "password": CANARY}),
        resource("module.auth.aws_cognito_user_in_group.e2e_admin[0]", {"id": "fixture"}),
        resource("module.auth.aws_ssm_parameter.e2e_admin_email[0]", param),
        resource("module.auth.aws_ssm_parameter.e2e_admin_password[0]", param),
    ]}


def workspace(root):
    for folder in ("bin", "scripts/ci", "terraform/environments/dev", "terraform/modules/lambda/.terraform/tmp"):
        (root / folder).mkdir(parents=True)
    for _, binary in FUNCTIONS.values():
        (root / f"terraform/modules/lambda/.terraform/tmp/{binary}.zip").write_bytes(ZIP)
    for script in ("deploy_passkey_infrastructure.sh", "ci/check_backup_plan.py",
                   "ci/summarize_plan.py", "ci/check_dev_routine_plan.py"):
        shutil.copyfile(ROOT / "scripts" / script, root / "scripts" / script)
    rotation = (ROOT / "scripts/rotate_dev_access.py").read_text()
    (root / "scripts/rotate_dev_access.py").write_text(
        re.sub(r'^DEV_ACCOUNT = "[0-9]{12}"$', f'DEV_ACCOUNT = "{ACCOUNT}"', rotation, flags=re.M))
    mfa = (ROOT / "scripts/configure_passkey_mfa.py").read_text()
    (root / "scripts/configure_passkey_mfa.py").write_text(
        re.sub(r"^RP_IDS = .*", "RP_IDS = {'dev': 'dev.test', 'prd': 'prd.test'}", mfa, flags=re.M))

    (root / "bin/python3").symlink_to(sys.executable)
    commands = {
        "terraform": r'''
          case "$1" in
            plan) touch tfplan.binary; exit 2 ;;
            show) cat "$FIXTURE"; exit ;;
          esac
          case "$2" in
            plan) echo plan >>"$LOG"; echo fixture >"${4#-out=}" ;;
            show)
              test -f "$4" || exit 1
              echo show >>"$LOG"
              if [ "$SCENARIO" = show-error ] && [ "$(grep -c show "$LOG")" = 2 ]; then exit 1; fi
              cat "$FIXTURE" ;;
            apply) echo apply >>"$LOG"; test -f "$5" && [ "$SCENARIO" != deny ] ;;
            *) exit 1 ;;
          esac
        ''',
        "aws": r'''
          case "$2" in
            get-parameter) echo '{"Parameter":{"Value":"fixture"}}' ;;
            describe-user-pool)
              if [ "$SCENARIO" = tier ]; then echo '{"UserPool":{"UserPoolTier":"LITE"}}'
              elif [ "$SCENARIO" = sign-in ]; then echo '{"UserPool":{"UserPoolTier":"PLUS"}}'
              else echo '{"UserPool":{"UserPoolTier":"PLUS","Policies":{"SignInPolicy":{"AllowedFirstAuthFactors":["PASSWORD","WEB_AUTHN"]}}}}'; fi ;;
            get-user-pool-mfa-config)
              echo getmfa >>"$LOG"
              if [ "$SCENARIO" = mfa ] || { [ "$SCENARIO" = race ] && [ "$(grep -c getmfa "$LOG")" -ge 3 ]; }; then
                echo '{"MfaConfiguration":"ON","SoftwareTokenMfaConfiguration":{"Enabled":true}}'
              else
                echo '{"MfaConfiguration":"ON","SoftwareTokenMfaConfiguration":{"Enabled":true},"WebAuthnConfiguration":{"RelyingPartyId":"dev.test","UserVerification":"required","FactorConfiguration":"MULTI_FACTOR_WITH_USER_VERIFICATION"}}'
              fi ;;
            describe-user-pool-client)
              echo client >>"$LOG"
              if [ "$SCENARIO" = client ]; then echo '{"UserPoolClient":{}}'
              else echo '{"UserPoolClient":{"ExplicitAuthFlows":["ALLOW_USER_AUTH"]}}'; fi ;;
            *) echo unexpected-write >>"$LOG"; exit 1 ;;
          esac
        ''',
        "bun": 'echo routes >>"$LOG"',
    }
    for name, body in commands.items():
        command = root / "bin" / name
        command.write_text("#!/bin/bash\nset -eu\n" + textwrap.dedent(body))
        command.chmod(0o700)


def run_shell(root, workflow, fixture, scenario="normal"):
    script = workflow.split("  deploy-infrastructure-dev:\n", 1)[1].split(
        "      - name: Terraform Apply\n", 1)[1].split("        run: |\n", 1)[1].split("\n      - name:", 1)[0]
    log = root / "calls"
    log.write_text("")
    (root / "fixture").write_text(json.dumps(fixture))
    env = {"PATH": f"{root}/bin:/usr/bin:/bin", "GITHUB_WORKSPACE": str(root),
           "TMPDIR": str(root), "DEV_E2E_ADMIN_SIGN_IN": "enabled",
           "LOG": str(log), "FIXTURE": str(root / "fixture"), "SCENARIO": scenario}
    result = subprocess.run(["bash", "-eo", "pipefail", "-c", textwrap.dedent(script)],
                            cwd=root / "terraform/environments/dev", env=env,
                            capture_output=True, text=True, timeout=20)
    return result, log.read_text().splitlines()


def examples():
    export = resource("module.content_backup.aws_lambda_function.export", {"id": "export"}, ["update"])
    for scenario in ("client", "sign-in", "tier", "mfa", "race", "show-error"):
        yield scenario, plan()
    yield "missing-plan-fields", {}
    for action in ("create", "delete", "update"):
        doc = plan()
        doc["resource_changes"].extend([function(), resource("aws_iam_role.extra", {}, [action])])
        yield f"mixed-iam-{action}", doc
    for case in ("normal", "unchanged", "export", "mixed", "configuration", "replace",
                 "pool", "cloudflare", "iam", "sms", "backup", "e2e", "incomplete"):
        doc = plan()
        changes = doc["resource_changes"]
        if case in ("normal", "mixed", "configuration", "replace"):
            changes.append(function())
        if case in ("export", "mixed"):
            changes.append(export)
        elif case == "configuration":
            changes[-1]["change"]["after"]["timeout"] = 31
        elif case == "replace":
            changes[-1]["change"]["actions"] = ["delete", "create"]
        elif case == "pool":
            changes[2]["change"].update(actions=["update"], after={"mfa_configuration": "ON", "name": "new"})
        elif case == "cloudflare":
            changes.append(resource("module.dns_cloudflare[0].cloudflare_dns_record.main", {}, ["update"]))
        elif case == "iam":
            changes.append(resource("aws_iam_role.extra", {}, ["update"]))
        elif case == "sms":
            changes[0]["change"]["actions"] = ["create"]
        elif case == "backup":
            changes.append(resource("module.content_backup.aws_s3_bucket.backup", {}, ["delete"]))
        elif case == "e2e":
            changes[4]["change"]["after"]["password"] = "different"
        elif case == "incomplete":
            doc["complete"] = False
        yield case, doc


class Routine(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="routine test ")
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name).resolve()
        workspace(cls.root)
        cls.checker = runpy.run_path(str(cls.root / "scripts/ci/check_dev_routine_plan.py"))

    def test_real_guards_and_shell(self):
        workflow = (ROOT / ".github/workflows/deploy.yml").read_text()
        for case, doc in examples():
            with self.subTest(case=case):
                result, calls = run_shell(self.root, workflow, doc, case)
                self.assertNotIn(CANARY, result.stdout + result.stderr)
                self.assertNotIn("routes", calls)
                self.assertNotIn("unexpected-write", calls)
                if case in ("normal", "unchanged"):
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual([x for x in calls if x != "getmfa"],
                                     ["client", "plan", "show", "show", "apply", "client"])
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertNotIn("apply", calls)
                    if case in ("client", "sign-in", "tier", "mfa"):
                        self.assertNotIn("plan", calls)

    def test_ci_advisory_keeps_plan_summary(self):
        ci = (ROOT / ".github/workflows/ci-secure.yml").read_text()
        shell = ci.split("  terraform-plan-dev:\n")[1].split("      - name: Terraform Plan\n")[1]
        script = textwrap.dedent(shell.split("        run: |\n")[1].split("\n      - name:")[0])
        cwd = self.root / "terraform/environments/dev"
        env = {"PATH": f"{self.root}/bin:/usr/bin:/bin", "RUNNER_TEMP": str(self.root),
               "GITHUB_OUTPUT": str(self.root / "outputs"), "SCENARIO": "ci",
               "FIXTURE": str(self.root / "fixture"), "LOG": str(self.root / "calls")}
        for case, doc in examples():
            if case not in ("normal", "mixed", "backup"):
                continue
            (self.root / "fixture").write_text(json.dumps(doc))
            summary = cwd / "tfplan-summary.md"
            summary.unlink(missing_ok=True)
            result = subprocess.run(["bash", "-eo", "pipefail", "-c", script], cwd=cwd,
                                    env=env, capture_output=True, text=True, timeout=15)
            self.assertNotIn(CANARY, result.stdout + result.stderr)
            self.assertEqual(result.returncode == 0, case != "backup")
            self.assertEqual(summary.exists(), case != "backup")
            self.assertEqual("::warning::" in result.stdout, case == "mixed")

    def test_all_function_names_and_hashes(self):
        doc = plan()
        self.assertEqual(len(FUNCTIONS), 16)
        source = (ROOT / "terraform/modules/lambda/main.tf").read_text()
        for key, (name, binary) in FUNCTIONS.items():
            self.assertRegex(source, rf'{key} = \{{\s+name\s+= "{name}"\s+description = .*\s+binary_name = "{binary}"')
            item = function(key)
            change = item["change"]
            change["after_unknown"].update({k: True for k in RULES["COMPUTED"]})
            for field in RULES["COMPUTED"]:
                change["after"].pop(field, None)
            doc["resource_changes"].append(item)
        doc["resource_changes"].append(resource("module.lambda.data.aws_caller_identity.sitebuild", {}, ["read"]))
        self.checker["check"](doc)
        doc["applyable"] = False
        with self.assertRaises(ValueError):
            self.checker["check"](doc)

    def test_non_routine(self):
        for change in [
            {"provider_name": "other/aws"}, {"name": "export"}, {"type": "aws_iam_role"},
            {"module_address": "module.other"}, {"index": 0}, {"address": "other"},
            {"mode": "data"}, {"previous_address": "old"}, {"deposed": "old"},
        ]:
            self.reject({**function(), **change})
        for patch in [
            {"actions": [a]} for a in ("delete", "create", "forget", "read", "no-op")
        ] + [{"importing": {}}, {"replace_paths": [["id"]]}, {"after_unknown": {"role": True}},
             {"after_unknown": {"environment": [{"variables": {"TEST": True}}]}},
             {"after_unknown": {"source_code_hash": True}}, {"after_unknown": None}]:
            item = function()
            item["change"].update(patch)
            self.reject(item)
        for field, value in [
            ("role", "other"), ("handler", "other"), ("architectures", ["x86_64"]),
            ("timeout", 31), ("memory_size", 512), ("publish", True), ("image_uri", "uri"),
            ("environment", []), ("source_code_hash", OLD), ("source_code_hash", "bad"),
            ("source_code_hash", base64.b64encode(hashlib.sha256(b"other ZIP").digest()).decode()),
            ("source_code_size", 12), ("version", "2"), ("filename", "other.zip"),
        ]:
            item = function()
            item["change"]["after"][field] = value
            self.reject(item)
        for field, value in [
            ("source_code_hash", "bad"), ("id", "wrong"), ("arn", "wrong"), ("function_name", "other"), ("publish", True),
            ("region", "us-east-1"), ("filename", "other.zip"), ("tags", {"Environment": "prd"}),
        ]:
            item = function()
            for side in ("before", "after"):
                item["change"][side][field] = value
            self.reject(item)

    def reject(self, item):
        with self.assertRaises((ValueError, KeyError, TypeError)):
            self.checker["check"]({**plan(), "resource_changes": [item]})

    def test_invalid_and_ambiguous(self):
        for patch in [{"resource_changes": []}, {"resource_changes": [function(), function()]},
                      {"action_invocations": [{}]}, {"deferred_changes": [{}]}, {"complete": False},
                      {"resource_drift": [{}]}, {"errored": True}, {"format_version": "other"},
                      {"output_changes": {"x": {"actions": ["update"]}}}]:
            with self.assertRaises((ValueError, KeyError, TypeError)):
                self.checker["check"]({**plan(), **patch})
        for body in (CANARY, '{"x": 1, "x": 2}', json.dumps({"invalid": CANARY})):
            result = subprocess.run([sys.executable, "-IS", str(self.root / "scripts/ci/check_dev_routine_plan.py")],
                                    input=body, text=True, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, "")
            self.assertNotIn(CANARY, result.stderr)


if __name__ == "__main__":
    unittest.main()
