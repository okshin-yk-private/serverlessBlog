"""Exercise the DEV workflow shell and real guards with only local, invented inputs."""

import base64
import copy
import hashlib
import json
from pathlib import Path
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
EXPORT_ZIP = b"separate backup fixture"
SHA = base64.b64encode(hashlib.sha256(ZIP).digest()).decode()
EXPORT_SHA = base64.b64encode(hashlib.sha256(EXPORT_ZIP).digest()).decode()
OLD = base64.b64encode(hashlib.sha256(b"old").digest()).decode()
RULES = runpy.run_path(str(ROOT / "scripts/ci/check_dev_routine_plan.py"))
FUNCTIONS = RULES["FUNCTIONS"]
EXPORT_PATH = "modules/content-backup/.terraform/tmp/posts-export_backup.zip"
EXPORT_ADDRESS = "module.content_backup.aws_lambda_function.export"
CERT = {
    "arn": CANARY, "domain_name": CANARY, "private_key": None, "status": "ISSUED",
    "not_before": "2026-01-01T00:00:00Z", "not_after": "2027-01-31T23:59:59Z",
    "renewal_eligibility": "ELIGIBLE", "renewal_summary": [], "tags": {"Name": CANARY},
}
RENEWED = {
    "not_before": "2026-12-01T00:00:00Z", "not_after": "2028-01-01T23:59:59Z",
    "renewal_summary": [{"renewal_status": "SUCCESS", "renewal_status_reason": CANARY,
                         "updated_at": "2026-12-01T00:00:00Z"}],
}
DRIFT_KEYS = ("drift_acm_validity", "drift_acm_renewal", "drift_cloudfront_etag", "drift_other", "drift_unknown")
KEYS = {"drift", "deferred", "invocations", "incomplete", "outputs", "code_updates", "denied_updates",
        "unknown_updates", "policy_unknown", "configuration_changes", "denied_reads", "archive_reads",
        "identity_reads", "pending_dependency", "other_rejected", *DRIFT_KEYS}
REJECTED = "DEV plan requires separate review. Routine deployment stopped.\n"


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
    if key == "export":
        address = EXPORT_ADDRESS
        name = "serverless-blog-content-backup-dev"
        role = name + "-role"
        archive = EXPORT_PATH
    else:
        address = "module.lambda.aws_lambda_function." + key
        name, binary, suffix = FUNCTIONS[key]
        role = f"blog-lambda-{suffix}-role"
        archive = f"modules/lambda/.terraform/tmp/{binary}.zip"
    value = {
        "function_name": name, "id": name,
        "arn": f"arn:aws:lambda:ap-northeast-1:{ACCOUNT}:function:{name}",
        "region": "ap-northeast-1", "handler": "bootstrap", "package_type": "Zip",
        "architectures": ["arm64"], "runtime": "provided.al2023", "publish": False,
        "filename": f"../../{archive}",
        "source_code_hash": OLD, "code_sha256": OLD, "last_modified": "previous",
        "environment": [{"variables": {"TEST": CANARY}}], "tags": {"Environment": "dev"},
        "timeout": 30, "role": f"arn:aws:iam::{ACCOUNT}:role/{role}", "version": "$LATEST",
    }
    if key == "export":
        value.update({
            "timeout": 120, "memory_size": 128, "tracing_config": [{"mode": "PassThrough"}],
            "tags": {"Environment": "dev", "Module": "content-backup"},
            "environment": [{"variables": {
                "TABLE_NAME": "serverless-blog-posts", "CATEGORIES_TABLE_NAME": "serverless-blog-categories",
                "BACKUP_BUCKET_NAME": f"{name}-{ACCOUNT}", "BACKUP_BUCKET_REGION": "ap-northeast-3",
            }}],
        })
    item = resource(address, value, ["update"])
    change = item["change"]
    change["after"]["source_code_hash"] = EXPORT_SHA if key == "export" else SHA
    change["after"].pop("last_modified")
    change["after_unknown"] = {"last_modified": True, "environment": [{"variables": {}}], "tags": {}}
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
    for _, binary, _ in FUNCTIONS.values():
        (root / f"terraform/modules/lambda/.terraform/tmp/{binary}.zip").write_bytes(ZIP)
    archive = root / "terraform" / EXPORT_PATH
    archive.parent.mkdir(parents=True)
    archive.write_bytes(EXPORT_ZIP)
    for script in ("deploy_passkey_infrastructure.sh", "ci/check_backup_plan.py",
                   "ci/summarize_plan.py", "ci/check_dev_routine_plan.py"):
        shutil.copyfile(ROOT / "scripts" / script, root / "scripts" / script)
    # Run the original CLIs, including argument parsing and all guards. Only
    # substitute fixture constants in memory, never persist a rewritten source.
    (root / "original").symlink_to(ROOT / "scripts", target_is_directory=True)
    (root / "scripts/rotate_dev_access.py").write_text(
        f'DEV_ACCOUNT = "{ACCOUNT}"\n' + textwrap.dedent("""
            from pathlib import Path
            import runpy

            script = Path(__file__).parents[1] / "original/rotate_dev_access.py"
            main = runpy.run_path(str(script))["main"]
            main.__globals__["DEV_ACCOUNT"] = DEV_ACCOUNT
            main()
        """))
    (root / "scripts/configure_passkey_mfa.py").write_text(textwrap.dedent("""
        import argparse
        from pathlib import Path
        import runpy
        import sys

        # The CLI has no main() function. Set fixture RP IDs immediately
        # before the real parser runs, retaining the environment choices.
        parse_args = argparse.ArgumentParser.parse_args
        def parse_fixture_args(parser, *args, **kwargs):
            sys.modules["__main__"].RP_IDS.update(dev="dev.test", prd="prd.test")
            return parse_args(parser, *args, **kwargs)

        argparse.ArgumentParser.parse_args = parse_fixture_args
        script = Path(__file__).parents[1] / "original/configure_passkey_mfa.py"
        runpy.run_path(str(script), run_name="__main__")
    """))

    (root / "bin/python3").symlink_to(sys.executable)
    commands = {
        "terraform": r'''
          case "$1" in
            plan)
              # Only the DEV CI Plan uses this form. Reject any other argv.
              [ "$*" = "plan -out=tfplan.binary -lock-timeout=5m -parallelism=5 -detailed-exitcode -no-color" ] || exit 97
              touch tfplan.binary
              printf "%s" "$DIAGNOSTIC"
              printf "%s" "$DIAGNOSTIC" >&2
              exit "${PLAN_EXIT:-2}" ;;
            show) cat "$FIXTURE"; printf "%s" "$DIAGNOSTIC" >&2; exit "${SHOW_EXIT:-0}" ;;
          esac
          case "$2" in
            plan) echo plan >>"$LOG"; echo fixture >"${4#-out=}" ;;
            show)
              test -f "$4" || exit 1
              echo show >>"$LOG"
              echo PRIVATE-FIXTURE >&2
              cat "$FIXTURE"
              if [ "$SCENARIO" = show-error ] && [ "$(grep -c show "$LOG")" = 2 ]; then exit 1; fi
              ;;
            apply) echo PRIVATE-FIXTURE; echo PRIVATE-FIXTURE >&2; echo apply >>"$LOG"; test -f "$5" && [ "$SCENARIO" != deny ] ;;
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
    # An address alone must still fail, with or without a valid app update.
    export = resource(EXPORT_ADDRESS, {"id": "export"}, ["update"])
    for case in ("backup-code", "all-code", "backup-role", "backup-config", "backup-unknown",
                 "backup-zip", "backup-replace", "backup-policy", "backup-other", "backup-swap"):
        doc = plan()
        changes = doc["resource_changes"]
        if case == "all-code":
            changes.extend(function(key) for key in FUNCTIONS)
        elif case != "backup-code":
            changes.append(function())
        item = function("export")
        changes.append(item)
        change = item["change"]
        if case == "backup-role":
            change["after"]["role"] = "other"
        elif case == "backup-config":
            change["after"]["environment"][0]["variables"]["BACKUP_BUCKET_NAME"] = CANARY
        elif case == "backup-unknown":
            change["after_unknown"]["role"] = True
        elif case == "backup-zip":
            change["after"]["source_code_hash"] = SHA
        elif case == "backup-replace":
            change["actions"] = ["delete", "create"]
        elif case == "backup-policy":
            changes.append(resource("module.content_backup.aws_iam_role_policy.export", {}, ["update"]))
        elif case == "backup-other":
            changes.append(resource("module.content_backup.aws_scheduler_schedule.export", {}, ["update"]))
        elif case == "backup-swap":
            for side in ("before", "after"):
                change[side]["role"] = changes[-2]["change"][side]["role"]
        yield case, doc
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


def mixed_plan():
    doc = plan()
    items = doc["resource_changes"]
    items.extend(function(key) for key in (*FUNCTIONS, "export"))
    for address in (
        "module.cdn.data.archive_file." + CANARY,
        "module.cdn.data.aws_caller_identity.edge",
        "module.monitoring.data.aws_caller_identity.monitoring",
        "module.codebuild.data.aws_caller_identity.current",
    ):
        item = resource(address, {}, ["read"])
        item["action_reason"] = "read_because_dependency_pending"
        items.append(item)
    for index in range(3):
        item = resource(f"module.fake.aws_iam_role_policy.{CANARY}{index}", {"policy": CANARY}, ["update"])
        item["change"].update(after_unknown={"policy": True}, after={})
        items.append(item)
    item = resource("module.cdn.aws_lambda_function." + CANARY, {"source_code_hash": OLD}, ["update"])
    item["change"].update(after_unknown={"source_code_hash": True}, after={})
    items.append(item)
    return doc


def drifted(kind="aws_acm_certificate", **after):
    # A refreshed record in the resource_drift shape. Addresses and values are private.
    acm = kind == "aws_acm_certificate"
    item = resource(f"module.{CANARY}.{kind}.{CANARY}", copy.deepcopy(
        CERT if acm else {"etag": "E1" + CANARY, "id": CANARY, "status": "Deployed"}), ["update"])
    mask = {"private_key": True, "renewal_summary": [], "tags": {}} if acm else {}
    item["change"].update(before_sensitive=mask, after_sensitive=copy.deepcopy(mask))
    item["change"]["after"].update(after)
    return item


def drift_cases():
    # Counts in DRIFT_KEYS order. A record counts once in each category it touches.
    cdn, unknown = "aws_cloudfront_distribution", (0, 0, 0, 0, 1)
    yield "validity", [drifted(not_after=RENEWED["not_after"])], (1, 0, 0, 0, 0)
    yield "validity-both", [drifted(not_before=CANARY, not_after=CANARY)], (1, 0, 0, 0, 0)
    yield "summary", [drifted(renewal_summary=RENEWED["renewal_summary"])], (0, 1, 0, 0, 0)
    yield "eligibility", [drifted(renewal_eligibility="INELIGIBLE")], (0, 1, 0, 0, 0)
    yield "renewed", [drifted(**RENEWED)], (1, 1, 0, 0, 0)
    yield "etag", [drifted(cdn, etag="E2")], (0, 0, 1, 0, 0)
    yield "two-records", [drifted(**RENEWED), drifted(not_after=CANARY)], (2, 1, 0, 0, 0)
    yield "acm-and-other", [drifted(**RENEWED, tags={})], (1, 1, 0, 1, 0)
    yield "etag-and-other", [drifted(cdn, etag="E2", status="InProgress")], (0, 0, 1, 1, 0)
    item = drifted(**RENEWED)
    item["change"]["after_unknown"] = {"status": True}
    del item["change"]["after"]["status"]
    yield "acm-and-unknown", [item], (1, 1, 0, 0, 1)
    item = drifted(not_after=CANARY)
    item["change"]["after_unknown"] = {CANARY: True}
    yield "unknown-elsewhere", [item], (1, 0, 0, 0, 1)
    # A named attribute is never missing, null, sensitive or of another shape.
    for field, value in (("not_after", None), ("not_after", 1), ("not_after", [CANARY]), ("not_before", {}),
                         ("renewal_summary", None), ("renewal_summary", {CANARY: CANARY}),
                         ("renewal_summary", [CANARY]), ("renewal_eligibility", False)):
        yield "shape-" + field, [drifted(**{field: value})], unknown
    for value in (None, 1, [CANARY]):
        yield "shape-etag", [drifted(cdn, etag=value)], unknown
    for kind, field in (("aws_acm_certificate", "not_after"), (cdn, "etag")):
        item = drifted(kind)
        del item["change"]["after"][field]
        yield "missing-" + field, [item], unknown
    item = drifted(not_after=CANARY)
    item["change"]["after_sensitive"]["not_after"] = True
    yield "sensitive-validity", [item], unknown
    item = drifted()
    item["change"]["before_sensitive"]["not_after"] = True
    yield "sensitivity-only-validity", [item], unknown
    item = drifted(**RENEWED)
    item["change"].update(before_sensitive=True, after_sensitive=True)
    yield "all-sensitive", [item], unknown
    item = drifted()
    item["change"]["after_sensitive"]["tags"] = True
    yield "sensitivity-only-other", [item], (0, 0, 0, 1, 0)
    yield "sensitive-other", [drifted(private_key=CANARY)], (0, 0, 0, 1, 0)
    # Masks of an equal value can differ in shape (missing, [], {}) without a sensitive
    # mark. That field is unchanged, in either direction; a real change still counts.
    for side in ("before_sensitive", "after_sensitive"):
        shape_only = drifted()
        for field in ("renewal_summary", "tags"):
            del shape_only["change"][side][field]
        yield "mask-shape-" + side, [shape_only], unknown
        yield "mask-shape-order-" + side, [shape_only, drifted(not_after=CANARY)], (1, 0, 0, 0, 1)
        yield "mask-shape-order-reversed-" + side, [drifted(not_after=CANARY), shape_only], (1, 0, 0, 0, 1)
        for after, expected in (({"not_after": CANARY}, (1, 0, 0, 0, 0)),
                                ({"renewal_summary": RENEWED["renewal_summary"]}, (0, 1, 0, 0, 0)),
                                ({"tags": {}}, (0, 0, 0, 1, 0))):
            item = drifted(**after)
            for field in ("renewal_summary", "tags"):
                del item["change"][side][field]
            yield "mask-shape-and-change-" + side, [item], expected
        # A real sensitive mark on one side still makes the field unknown or other.
        item = drifted()
        item["change"][side].update(renewal_summary=True, tags=True)
        yield "mask-sensitive-" + side, [item], (0, 0, 0, 1, 1)
    # An etag of another resource or provider is not the distribution's.
    for kind in ("aws_cloudfront_function", "aws_cloudfront_cache_policy", "aws_s3_object", "aws_acm_certificate"):
        yield "etag-" + kind, [drifted(kind, etag="E2")], (0, 0, 0, 1, 0)
    item = drifted(cdn, etag="E2")
    item["provider_name"] = RULES["PROVIDERS"]["cloudflare"]
    yield "etag-provider", [item], (0, 0, 0, 1, 0)
    yield "etag-nested", [drifted(cdn, origin=[{"etag": "E2"}])], (0, 0, 0, 1, 0)
    hostile = "\n::warning::" + CANARY + "\r\x1b[31m \"\\"
    yield "dynamic", [drifted("aws_" + hostile, **{hostile: hostile})], (0, 0, 0, 1, 0)
    item = drifted(cdn)
    del item["change"]["after"]["status"]
    yield "missing-other", [item], (0, 0, 0, 1, 0)
    item = drifted(cdn)
    item["change"]["before"][CANARY] = None
    yield "missing-null", [item], (0, 0, 0, 1, 0)
    # Anything but a visible update of a managed object is unknown.
    for actions in (["delete"], ["create"], ["no-op"], ["read"], ["delete", "create"], "update", None):
        item = drifted(not_after=CANARY)
        item["change"]["actions"] = actions
        yield "actions", [item], unknown
    item = drifted()
    item["change"].update(actions=["delete"], after=None, after_sensitive=False)
    yield "deleted", [item], unknown
    for patch in ({"mode": "data"}, {"deposed": CANARY}, {"type": [CANARY]}, {"change": None}, {"change": {}}):
        yield "record", [{**drifted(not_after=CANARY), **patch}], unknown
    for patch in ({"after_unknown": True}, {"after_unknown": None}, {"after_unknown": []},
                  {"before_sensitive": None}, {"after_sensitive": CANARY},
                  {"before": None}, {"before": []}, {"after": CANARY}):
        item = drifted(not_after=CANARY)
        item["change"].update(patch)
        yield "change", [item], unknown
    yield "unchanged", [drifted()], unknown
    yield "nan", [drifted(not_after=CANARY, tags={CANARY: float("nan")})], unknown
    yield "malformed", [CANARY, None, [], {}], (0, 0, 0, 0, 4)
    yield "mixed", [drifted(**RENEWED), drifted(cdn, etag="E2"), drifted(cdn, status=CANARY), CANARY], (1, 1, 1, 1, 1)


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
                if case in ("normal", "unchanged", "backup-code", "all-code"):
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual([x for x in calls if x != "getmfa"],
                                     ["client", "plan", "show", "show", "apply", "client"])
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertNotIn("apply", calls)
                    if case in ("client", "sign-in", "tier", "mfa"):
                        self.assertNotIn("plan", calls)

    def test_routine_child_requires_imported_gate(self):
        result = subprocess.run(
            ["bash", str(self.root / "scripts/deploy_passkey_infrastructure.sh"), "dev"],
            env={"PATH": f"{self.root}/bin:/usr/bin:/bin", "DEV_ROUTINE_APPLY": "true"},
            capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stderr, "Missing DEV saved-plan gate\n")

    def test_private_stage_boundaries(self):
        workflow = (ROOT / ".github/workflows/deploy.yml").read_text()
        clean = next(doc for case, doc in examples() if case == "all-code")
        rejected = plan()
        rejected["resource_changes"].append(
            resource("module.content_backup.aws_s3_bucket." + CANARY, {}, ["delete"]))
        for case, doc, events in [
            ("backup-rejected", rejected, []),
            ("show-error", clean, ["re-show failed"]),
            ("mixed", mixed_plan(), ["re-show succeeded", "routine gate failed"]),
            ("deny", clean, ["re-show succeeded", "routine gate succeeded",
                             "apply command starting", "apply command failed"]),
            ("normal", clean, ["re-show succeeded", "routine gate succeeded",
                               "apply command starting", "apply command succeeded"]),
        ]:
            with self.subTest(case=case):
                result, calls = run_shell(self.root, workflow, doc, case)
                self.assertEqual(result.returncode == 0, case == "normal")
                self.assertEqual(calls.count("apply"), int(case in ("deny", "normal")))
                self.assertFalse(list(self.root.rglob("recheck.json")))
                self.assertFalse(list(self.root.rglob("terraform.log")))
                output = result.stdout + result.stderr
                self.assertNotIn(CANARY, output)
                self.assertNotIn("module.", output)
                self.assertEqual([line[4:] for line in result.stderr.splitlines()
                                  if line.startswith("DEV ") and "rejected" not in line], events)
                if case == "backup-rejected":
                    self.assertIn('"phase":"final-backup-check"', output)
                    self.assertEqual(calls.count("show"), 1)
                if case == "mixed":
                    counts = json.loads(output.split("DEV routine rejected ")[1].splitlines()[0])
                    self.assertEqual([counts[k] for k in (
                        "code_updates", "denied_updates", "unknown_updates", "policy_unknown",
                        "denied_reads", "archive_reads", "identity_reads", "pending_dependency",
                    )], [17, 4, 4, 3, 1, 1, 3, 4])

    def test_ci_required_routine(self):
        ci = (ROOT / ".github/workflows/ci-secure.yml").read_text()
        shell = ci.split("  terraform-plan-dev:\n")[1].split("      - name: Terraform Plan\n")[1]
        script = textwrap.dedent(shell.split("        run: |\n")[1].split("\n      - name:")[0])
        cwd = self.root / "terraform/environments/dev"
        outputs = self.root / "outputs"
        summary = cwd / "tfplan-summary.md"
        clean = next(doc for case, doc in examples() if case == "all-code")
        bad = next(doc for case, doc in examples() if case == "configuration")
        bad.update(resource_drift=[{"address": CANARY}], deferred_changes=[{"value": CANARY}])
        for case, doc in [("mixed", mixed_plan()), ("configuration", bad), ("show", clean),
                          ("invalid", {}), ("normal", clean), ("unchanged", plan())]:
            with self.subTest(case=case):
                outputs.unlink(missing_ok=True)
                summary.unlink(missing_ok=True)
                (self.root / "fixture").write_text(json.dumps(doc))
                env = {"PATH": f"{self.root}/bin:/usr/bin:/bin", "RUNNER_TEMP": str(self.root),
                       "GITHUB_OUTPUT": str(outputs), "DEV_ROUTINE": "true", "DIAGNOSTIC": CANARY,
                       "PLAN_EXIT": "0" if case == "unchanged" else "2",
                       "SHOW_EXIT": "1" if case == "show" else "0", "FIXTURE": str(self.root / "fixture")}
                result = subprocess.run(["bash", "-eo", "pipefail", "-c", script], cwd=cwd,
                                        env=env, capture_output=True, text=True, timeout=15)
                success = case in ("normal", "unchanged")
                self.assertEqual(result.returncode == 0, success)
                self.assertEqual(summary.exists(), success)
                self.assertEqual(outputs.exists(), success)
                output = result.stdout + result.stderr
                if success:
                    self.assertEqual(outputs.read_text(), "routine-passed=true\nexitcode=" + env["PLAN_EXIT"] + "\n")
                    output += summary.read_text() + outputs.read_text()
                if case == "configuration":
                    for field in ("drift", "deferred", "configuration_changes"):
                        self.assertIn(f'"{field}": 1', output)
                if case == "show":
                    self.assertEqual(output, "DEV plan show failed\n")
                self.assertNotIn(CANARY, output)
                self.assertNotIn("module.", output)
                self.assertNotIn("::warning::", output)

    def test_ci_advisory_keeps_plan_summary(self):
        ci = (ROOT / ".github/workflows/ci-secure.yml").read_text()
        shell = ci.split("  terraform-plan-dev:\n")[1].split("      - name: Terraform Plan\n")[1]
        script = textwrap.dedent(shell.split("        run: |\n")[1].split("\n      - name:")[0])
        cwd = self.root / "terraform/environments/dev"
        env = {"PATH": f"{self.root}/bin:/usr/bin:/bin", "RUNNER_TEMP": str(self.root),
               "GITHUB_OUTPUT": str(self.root / "outputs"), "SCENARIO": "ci", "DEV_ROUTINE": "false", "DIAGNOSTIC": CANARY,
               "FIXTURE": str(self.root / "fixture"), "LOG": str(self.root / "calls")}
        for case, doc in examples():
            if case not in ("normal", "mixed", "backup", "backup-code", "all-code", "backup-role"):
                continue
            (self.root / "fixture").write_text(json.dumps(doc))
            summary = cwd / "tfplan-summary.md"
            summary.unlink(missing_ok=True)
            result = subprocess.run(["bash", "-eo", "pipefail", "-c", script], cwd=cwd,
                                    env=env, capture_output=True, text=True, timeout=15)
            self.assertNotIn(CANARY, result.stdout + result.stderr)
            self.assertEqual(result.returncode == 0, case != "backup")
            self.assertEqual(summary.exists(), case != "backup")
            self.assertEqual("::warning::" in result.stdout, case in ("mixed", "backup-role"))

    def test_ci_diagnostics_and_cleanup(self):
        ci = (ROOT / ".github/workflows/ci-secure.yml").read_text()
        job = ci.split("  terraform-plan-dev:\n")[1].split("  terraform-plan-prd:\n")[0]
        script = textwrap.dedent(job.split("      - name: Terraform Plan\n")[1]
                                 .split("        run: |\n")[1].split("\n      - name:")[0])
        cleanup = job.split("      - name: Remove raw plan files\n")[1].split("        run: ")[1].splitlines()[0]
        cwd = self.root / "terraform/environments/dev"
        summary = cwd / "tfplan-summary.md"
        outputs = self.root / "outputs"
        fixture = self.root / "fixture"
        fixture.write_text(json.dumps(plan()))
        (cwd / "tfplan.json").unlink(missing_ok=True)
        for code, message, category in [
            (1, "AccessDeniedException", "permission"),
            (3, "Error acquiring the state lock: AccessDenied", "lock"),
            (4, "Error releasing the state lock", "lock"),
            (7, "Invalid value for input variable", "input"),
            (8, "TLS handshake timeout", "network"),
            (42, "unknown", "other"),
            (0, "UnauthorizedOperation", None),
            (2, "connection refused", None),
        ]:
            with self.subTest(code=code):
                summary.unlink(missing_ok=True)
                outputs.unlink(missing_ok=True)
                hostile = f"{message}\n::warning::{CANARY}\r\x1b[31m\nvalue={CANARY}\n" + CANARY * 5000
                env = {"PATH": f"{self.root}/bin:/usr/bin:/bin", "RUNNER_TEMP": str(self.root),
                       "GITHUB_OUTPUT": str(outputs), "FIXTURE": str(fixture), "SCENARIO": "ci",
                       "DEV_ROUTINE": "false", "DIAGNOSTIC": hostile, "PLAN_EXIT": str(code)}
                result = subprocess.run(["bash", "-eo", "pipefail", "-c", script], cwd=cwd,
                                        env=env, capture_output=True, text=True, timeout=15)
                self.assertFalse((cwd / "tfplan_output.txt").exists())
                self.assertEqual(result.returncode, code if category else 0)
                self.assertEqual(result.stderr, "")
                if category:
                    self.assertEqual(result.stdout, f"Terraform plan failed. Diagnostic category: {category}\n")
                    self.assertFalse(summary.exists() or outputs.exists() or (cwd / "tfplan.json").exists())
                else:
                    self.assertEqual(result.stdout, summary.read_text())
                    self.assertNotIn(CANARY, result.stdout)
                    self.assertEqual(outputs.read_text(), f"exitcode={code}\n")
                subprocess.run(["bash", "-e", "-c", cleanup], cwd=cwd, env=env,
                               check=True, capture_output=True, timeout=5)
                for name in ("tfplan.binary", "tfplan.json", "tfplan_output.txt"):
                    self.assertFalse((cwd / name).exists())

    def test_ci_broken_classifier_cannot_publish_or_turn_failure_into_success(self):
        ci = (ROOT / ".github/workflows/ci-secure.yml").read_text()
        job = ci.split("  terraform-plan-dev:\n")[1].split("  terraform-plan-prd:\n")[0]
        script = textwrap.dedent(job.split("      - name: Terraform Plan\n")[1]
                                 .split("        run: |\n")[1].split("\n      - name:")[0])
        cwd = self.root / "terraform/environments/dev"
        summary = cwd / "tfplan-summary.md"
        summary.unlink(missing_ok=True)
        for code in (0, 1, 2, 23):
            for status in (0, 1):
                env = {"PATH": f"{self.root}/bin:/usr/bin:/bin", "PLAN_EXIT": str(code),
                       "DIAGNOSTIC": CANARY, "CLASSIFIER": str(status)}
                broken = "awk() { cat; echo ::warning::INVALID; return \"$CLASSIFIER\"; }\n"
                result = subprocess.run(["bash", "-eo", "pipefail", "-c", broken + script],
                                        cwd=cwd, env=env, capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 1 if code in (0, 2) else code)
                self.assertEqual(result.stdout, "Terraform plan failed. Diagnostic category: other\n")
                self.assertFalse(result.stderr or summary.exists())

    def test_all_function_names_and_hashes(self):
        doc = plan()
        self.assertEqual(len(FUNCTIONS), 16)
        source = (ROOT / "terraform/modules/lambda/main.tf").read_text()
        roles = (ROOT / "terraform/modules/lambda/iam.tf").read_text()
        for key, (name, binary, suffix) in FUNCTIONS.items():
            self.assertRegex(source, rf'{key} = \{{\s+name\s+= "{name}"\s+description = .*\s+binary_name = "{binary}"')
            role = "lambda_" + suffix.replace("-", "_")
            block = source.split(f'resource "aws_lambda_function" "{key}" {{')[1].split("\n}")[0]
            self.assertRegex(block, rf'role\s+= aws_iam_role\.{role}\.arn')
            self.assertRegex(roles, rf'resource "aws_iam_role" "{role}" \{{\s+name\s+= "blog-lambda-{suffix}-role"')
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

    def test_backup_contract_and_mixed_updates(self):
        dev = (ROOT / "terraform/environments/dev/main.tf").read_text()
        self.assertRegex(dev, r'module "content_backup" \{\s+source = "../../modules/content-backup"')
        source = (ROOT / "terraform/modules/content-backup/main.tf").read_text()
        for line in (
            'function_name = "${var.project_name}-content-backup-${var.environment}"',
            'binary_name = "posts-export_backup"',
            'name = "${local.function_name}-role"',
            'output_path = "${path.module}/.terraform/tmp/${local.binary_name}.zip"',
            'resource "aws_lambda_function" "export" {',
            'role = aws_iam_role.export.arn',
            'filename = data.archive_file.export.output_path',
            'source_code_hash = data.archive_file.export.output_base64sha256',
        ):
            self.assertIn(line, " ".join(source.split()))
        functions = [function(key) for key in FUNCTIONS] + [function("export")]
        self.assertEqual(len({item["address"] for item in functions}), 17)
        for order in (functions, functions[::-1]):
            self.checker["check"]({**plan(), "resource_changes": order})
            for extra in (resource("module.content_backup.aws_iam_role.export", {}, ["update"]),
                          resource("module.content_backup.aws_s3_bucket.backup", {}, ["update"]),
                          resource("module.cdn.aws_lambda_function.edge", {}, ["update"])):
                for mixed in (order + [extra], [extra] + order):
                    with self.assertRaises((ValueError, KeyError)):
                        self.checker["check"]({**plan(), "resource_changes": mixed})

    def test_backup_substitution_and_unknowns(self):
        export = function("export")
        for patch in (
            {"name": "create_post"}, {"module_address": "module.lambda"},
            {"address": "module.lambda.aws_lambda_function.export"},
            {"provider_name": "other/aws"}, {"index": 0}, {"previous_address": "old"},
        ):
            self.reject({**export, **patch})
        for key in (*FUNCTIONS, "export"):
            item = function(key)
            for side in ("before", "after"):
                item["change"][side]["role"] += "-other"
            self.reject(item)
        for field, value in (
            ("function_name", "other"), ("id", "other"), ("arn", "other"),
            ("region", "ap-northeast-3"), ("timeout", 30), ("memory_size", 512),
            ("tags", {"Environment": "dev", "Module": "lambda"}),
            ("filename", function()["change"]["before"]["filename"]),
            ("environment", []), ("s3_bucket", "other"), ("publish", True),
        ):
            item = function("export")
            for side in ("before", "after"):
                item["change"][side][field] = value
            self.reject(item)
        for key in export["change"]["before"]["environment"][0]["variables"]:
            item = function("export")
            for side in ("before", "after"):
                item["change"][side]["environment"][0]["variables"][key] = CANARY
            self.reject(item)
        for field in ("role", "filename", "source_code_hash", "environment", "tracing_config", "tags"):
            item = function("export")
            item["change"]["after_unknown"][field] = True
            item["change"]["after"].pop(field)
            self.reject(item)
        archive = self.root / "terraform" / EXPORT_PATH
        try:
            archive.write_bytes(ZIP)
            self.reject(export)
            archive.unlink()
            self.reject(export)
            target = self.root / "other.zip"
            target.write_bytes(EXPORT_ZIP)
            archive.symlink_to(target)
            self.reject(export)
        finally:
            archive.unlink(missing_ok=True)
            archive.write_bytes(EXPORT_ZIP)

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

    def gate(self, body, *args):
        return subprocess.run([sys.executable, "-IS", str(self.root / "scripts/ci/check_dev_routine_plan.py"), *args],
                              input=body, text=True, capture_output=True, timeout=10)

    def diagnose(self, doc):
        # Rejected output is one line of fixed keys and integers, whatever the input holds.
        result = self.gate(json.dumps(doc), "--diagnostics")
        self.assertEqual((result.returncode, result.stderr), (1, REJECTED))
        counts = json.loads(result.stdout.removeprefix("DEV routine rejected "))
        self.assertEqual(set(counts), KEYS)
        self.assertTrue(all(type(value) is int for value in counts.values()))
        self.assertEqual(result.stdout, "DEV routine rejected " + json.dumps(counts, sort_keys=True) + "\n")
        self.assertNotIn(CANARY, result.stdout + result.stderr)
        return counts

    def test_drift_diagnostics(self):
        # 291 unchanged resources, two of them also refreshed outside Terraform.
        acm = drifted(**RENEWED)
        acm["change"]["after_sensitive"]["renewal_summary"] = [{}]
        cdn = drifted("aws_cloudfront_distribution", etag="E2")
        doc = {**plan(), "resource_drift": [acm, cdn], "resource_changes": [
            resource(f"module.{CANARY}.aws_s3_object.{CANARY}{index}", {"etag": CANARY}) for index in range(289)
        ] + [resource(item["address"], item["change"]["after"]) for item in (acm, cdn)]}
        with self.assertRaises(ValueError):
            self.checker["check"](doc)
        self.assertEqual(self.diagnose(doc), {**dict.fromkeys(KEYS, 0), "drift": 2, "drift_acm_validity": 1,
                                              "drift_acm_renewal": 1, "drift_cloudfront_etag": 1})
        for case, records, expected in drift_cases():
            with self.subTest(case=case):
                doc = {**plan(), "resource_drift": records}
                with self.assertRaises(ValueError):
                    self.checker["check"](doc)
                counts = self.diagnose(doc)
                self.assertEqual(counts["drift"], len(records))
                self.assertEqual(tuple(counts[key] for key in DRIFT_KEYS), expected)
                self.assertEqual(sum(counts[key] for key in KEYS - {"drift", *DRIFT_KEYS}), 0)

    def test_drift_gate_parity(self):
        clean = next(doc for case, doc in examples() if case == "all-code")
        drift = [drifted(**RENEWED)]
        for doc, args in ((clean, ()), (clean, ("--diagnostics",)), (plan(), ("--diagnostics",))):
            result = self.gate(json.dumps(doc), *args)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))
        # Drift alone rejects an allowed plan. The other counts keep their meaning.
        self.assertEqual(self.diagnose({**clean, "resource_drift": drift}), {
            **dict.fromkeys(KEYS, 0), "drift": 1, "code_updates": 17, "drift_acm_validity": 1, "drift_acm_renewal": 1})
        bad = next(doc for case, doc in examples() if case == "configuration")
        self.assertEqual(self.diagnose(bad), {**dict.fromkeys(KEYS, 0), "denied_updates": 1,
                                              "unknown_updates": 1, "configuration_changes": 1})
        counts = self.diagnose(mixed_plan())
        self.assertEqual([counts[key] for key in DRIFT_KEYS], [0] * 5)
        result = self.gate(json.dumps({**clean, "resource_drift": drift}))
        self.assertEqual((result.returncode, result.stdout, result.stderr), (1, "", REJECTED))
        # Only a list holds drift records. Any other container is one unknown, even
        # when empty, and drift keeps the base count. Missing or [] adds nothing.
        for container in (CANARY[:7], CANARY, "", {}, {CANARY: CANARY}, drift[0]):
            doc = {**plan(), "resource_drift": container}
            with self.assertRaises(ValueError):
                self.checker["check"](doc)
            self.assertEqual(self.diagnose(doc), {**dict.fromkeys(KEYS, 0), "drift": len(container), "drift_unknown": 1})
        for doc in (bad, {**bad, "resource_drift": []}):
            self.assertEqual([self.diagnose(doc)[key] for key in DRIFT_KEYS], [0] * 5)
        # Diagnostics that cannot run keep the existing fallback and rejection.
        for body in ("", CANARY, "null", "[]", "{}", '{"x": 1, "x": 2}', json.dumps({"resource_drift": drift}),
                     json.dumps({**clean, "resource_drift": 1})):
            result = self.gate(body, "--diagnostics")
            self.assertEqual((result.returncode, result.stdout, result.stderr),
                             (1, 'DEV routine rejected {"unclassified": 1}\n', REJECTED))


if __name__ == "__main__":
    unittest.main()
