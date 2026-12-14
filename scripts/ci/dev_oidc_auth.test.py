"""Only fictitious GitHub, STS and CLI responses. No default AWS or HTTP client."""

import base64
import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import stat
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs
from datetime import datetime, timezone

auth = runpy.run_path(str(Path(__file__).with_name("dev_oidc_auth.py")))
module = auth["main"].__globals__
ACCOUNT = "1" * 12
REPO = "fixture/project"
PREFIX = f"arn:aws:iam::{ACCOUNT}:role/"
NOW = 1900000000
BRANCH = "refs/heads/develop"
QUEUE = "refs/heads/gh-readonly-queue/develop/pr-4-abcdef"
URL = "https://pipelines.actions.githubusercontent.com/path/idtoken?api-version=2.0"
INFRA = "deploy-infrastructure-dev"
PLAN = "terraform-plan-dev"
SITE = {
    "build-frontend-admin": ("admin-build", "frontend"),
    "deploy-admin-dev": ("admin-pub", "frontend"),
    "build-astro": ("astro-build", "astro"),
    "deploy-astro-dev": ("astro-pub", "astro"),
}


class Contract(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.profile = self.root / "dev-job-aws/credentials"
        self.exports = self.root / "exports"
        self.event_path = self.root / "event"
        self.calls = []
        self.configure()

    def configure(self, job=INFRA, event="push", component="all", ref=BRANCH):
        plan = job == PLAN
        workflow = "ci-secure" if plan else "deploy"
        if job in SITE:
            role, scope, purpose = "serverless-blog-dev-site", "dev-site", SITE[job][0]
        elif plan:
            role, scope, purpose = "fixture-plan", "dev", "plan"
        else:
            role, scope, purpose = "serverless-blog-dev-apply", "dev-apply", "infra"
        refname = f"{REPO}/.github/workflows/{workflow}.yml@{ref}"
        self.env = {
            "PATH": "/fixture", "GITHUB_JOB": job, "GITHUB_REF": ref,
            "GITHUB_REPOSITORY": REPO, "GITHUB_REPOSITORY_ID": "42", "GITHUB_SHA": "a"*40,
            "GITHUB_RUN_ID": "123", "GITHUB_RUN_ATTEMPT": "2", "GITHUB_EVENT_NAME": event,
            "GITHUB_EVENT_PATH": str(self.event_path), "GITHUB_WORKFLOW_REF": refname,
            "GITHUB_ENV": str(self.exports), "AWS_REGION": "ap-northeast-1",
            "DEV_ROLE_ARN": PREFIX + role, "TARGET_ENV": "dev", "DEPLOY_ENV": scope,
            "RUNNER_TEMP": str(self.root), "ACTIONS_ID_TOKEN_REQUEST_URL": URL,
            "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "fixture-bearer",
        }
        if job in SITE:
            self.env["DEV_SITE_PURPOSE"] = purpose
        self.payload = {
            "inputs": {"environment": "dev", "components": component, "rotate_dev_access": "false"},
            "pull_request": {"head": {"repo": {"full_name": REPO}}, "base": {"ref": "develop"}},
            "merge_group": {"base_ref": BRANCH, "head_ref": ref},
        }
        self.claims = {
            "iss": "https://token.actions.githubusercontent.com", "aud": "sts.amazonaws.com",
            "repository": REPO, "repository_id": "42", "repository_owner": "fixture",
            "environment": scope, "ref": ref, "event_name": event, "workflow_ref": refname,
            "run_id": "123", "run_attempt": "2", "sha": "a"*40, "nbf": NOW-10, "exp": NOW+300,
            "sub": f"repo:{REPO}:environment:{scope}",
        }
        self.session = f"dev-{purpose}-123-2"
        self.principal = f"arn:aws:sts::{ACCOUNT}:assumed-role/{role}/{self.session}"
        self.user = "AROAFIXTURE:" + self.session
        self.identity = {"Account": ACCOUNT, "Arn": self.principal, "UserId": self.user}
        self.xml = f"""<AssumeRoleWithWebIdentityResponse xmlns="{auth['NS'][1:-1]}">
          <AssumeRoleWithWebIdentityResult>
          <Audience>sts.amazonaws.com</Audience>
          <SubjectFromWebIdentityToken>{self.claims['sub']}</SubjectFromWebIdentityToken>
          <AssumedRoleUser><Arn>{self.principal}</Arn><AssumedRoleId>{self.user}</AssumedRoleId></AssumedRoleUser>
          <Credentials><AccessKeyId>fixtureAccess</AccessKeyId><SecretAccessKey>fixtureSecret</SecretAccessKey>
          <SessionToken>fixtureSession+/=</SessionToken><Expiration>{self.expiry(3600)}</Expiration></Credentials>
          </AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>"""
        self.fail = None

    @staticmethod
    def expiry(offset):
        return datetime.fromtimestamp(NOW + offset, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def fetch(self, req):
        self.calls.append(req)
        if self.fail == len(self.calls):
            raise OSError("fixture-private-error")
        if req.data is None:
            part = base64.urlsafe_b64encode(json.dumps(self.claims).encode()).decode().rstrip("=")
            return json.dumps({"value": f"header.{part}.signature"}).encode()
        return self.xml.encode()

    def cli(self, cmd, **kwargs):
        self.calls.append((cmd, kwargs, stat.S_IMODE(self.profile.stat().st_mode)))
        if self.fail == 3:
            raise OSError("fixture-private-error")
        return type("Result", (), {"stdout": json.dumps(self.identity)})

    def check(self, expected, count):
        self.calls.clear()
        self.event_path.write_text(json.dumps(self.payload))
        out, err = io.StringIO(), io.StringIO()
        with contextlib.ExitStack() as stack:
            for cm in [
                patch.dict(module, REPO_PIN=auth["digest"](REPO+":42"),
                           PLAN_PIN=auth["digest"]("fixture-plan"), fetch=self.fetch),
                patch("pathlib.Path.read_text", return_value=f'DEV_ACCOUNT = "{ACCOUNT}"'),
                patch("os.environ", self.env), patch("time.time", return_value=NOW),
                patch("subprocess.run", side_effect=self.cli),
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err),
            ]:
                stack.enter_context(cm)
            rc = auth["main"]()
        self.assertEqual(out.getvalue(), "")
        self.assertEqual(err.getvalue(), "" if expected else "DEV OIDC authentication failed\n")
        self.assertEqual(rc, 0 if expected else 1)
        self.assertEqual(len(self.calls), count)
        if not expected:
            self.assertFalse(self.profile.exists() or self.exports.exists())
            return
        oidc, sts, (cmd, options, mode) = self.calls
        self.assertEqual(oidc.full_url, URL + "&audience=sts.amazonaws.com")
        self.assertEqual(sts.full_url, "https://sts.ap-northeast-1.amazonaws.com/")
        self.assertFalse(sts.has_header("Authorization"))
        body = parse_qs(sts.data.decode())
        self.assertEqual(body["RoleSessionName"], [self.session])
        self.assertEqual(body["RoleArn"], [self.env["DEV_ROLE_ARN"]])
        self.assertEqual(body["DurationSeconds"], ["3600"])
        self.assertEqual(cmd[:3], ["aws", "sts", "get-caller-identity"])
        self.assertEqual(options["env"]["AWS_SHARED_CREDENTIALS_FILE"], str(self.profile))
        self.assertTrue(options["check"] and options["capture_output"])
        self.assertEqual(mode, 0o600)
        self.assertEqual(stat.S_IMODE(self.profile.parent.stat().st_mode), 0o700)
        published = self.exports.read_text()
        self.assertIn("AWS_PROFILE=dev-job\n", published)
        self.assertNotRegex(published, "fixture|arn:|"+ACCOUNT)
        self.profile.unlink()
        self.profile.parent.rmdir()
        self.exports.unlink()

    def test_each_route(self):
        for event, ref in [("pull_request", "refs/pull/4/merge"), ("merge_group", QUEUE)]:
            self.configure(PLAN, event, ref=ref)
            self.check(True, 3)
            self.env["DEV_ROLE_ARN"] = PREFIX + auth["APPLY_ROLE"]
            self.check(False, 0)
        sessions = set()
        self.assertEqual(set(auth["JOBS"]), {PLAN, INFRA, *SITE})
        for job, (_, allowed) in {INFRA: ("infra", "infrastructure"), **SITE}.items():
            self.configure(job)
            sessions.add(self.session)
            self.check(True, 3)
            for component in ("all", "astro", "frontend", "infrastructure", "", "bad", "all\n"):
                self.configure(job, "workflow_dispatch", component)
                ok = component in ("all", allowed)
                self.check(ok, 3 if ok else 0)
            self.configure(job)
            self.env["DEV_ROLE_ARN"] = PREFIX + "fixture-plan"
            self.check(False, 0)
            self.configure(job)
            self.identity["Arn"] += "-old"
            self.check(False, 3)
        self.assertEqual(len(sessions), 5)

    def test_site_is_not_a_plan_or_apply_session(self):
        self.configure(PLAN, "pull_request", ref="refs/pull/4/merge")
        self.env["DEV_ROLE_ARN"] = PREFIX + "serverless-blog-dev-site"
        self.check(False, 0)
        for job in [INFRA, *SITE]:
            other = "dev-site" if job == INFRA else "dev-apply"
            for scope in ["dev", "prod", "dev-e2e", other, "", other+"\n"]:
                self.configure(job)
                self.env["DEPLOY_ENV"] = scope
                self.check(False, 0)
            for role in ["", "serverless-blog-"+other, "serverless-blog-dev-e2e",
                         "path/serverless-blog-dev-site", "serverless-blog-dev-site\n"]:
                self.configure(job)
                self.env["DEV_ROLE_ARN"] = PREFIX + role if role else ""
                self.check(False, 0)
            for purpose in ["", "infra", "plan", *(pair[0] for pair in SITE.values())]:
                self.configure(job)
                if purpose != self.env.get("DEV_SITE_PURPOSE"):
                    self.env["DEV_SITE_PURPOSE"] = purpose
                    self.check(False, 0)
            self.configure(job)
            self.claims["environment"] = other
            self.check(False, 1)
            self.configure(job)
            self.claims["sub"] = f"repo:{REPO}:environment:{other}"
            self.check(False, 1)
            self.configure(job)
            self.xml = self.xml.replace(self.principal, self.principal.replace(
                "serverless-blog-"+self.env["DEPLOY_ENV"], "serverless-blog-"+other))
            self.check(False, 2)

    def test_site_no_fallback_or_cross_job_reuse(self):
        for job in SITE:
            self.configure(job)
            del self.env["DEV_SITE_PURPOSE"]
            self.check(False, 0)
            for other in [INFRA, *SITE]:
                if other != job:
                    self.configure(job)
                    self.env["GITHUB_JOB"] = other
                    self.check(False, 0)
            for key in ["AWS_DEV_APPLY_ROLE_ARN", "AWS_ROLE_ARN", "AWS_PROFILE",
                        "AWS_SHARED_CREDENTIALS_FILE", "AWS_ACCESS_KEY_ID"]:
                self.configure(job)
                self.env[key] = "other"
                self.check(False, 0)
            for event in ["pull_request", "merge_group", "pull_request_target", "workflow_run"]:
                self.configure(job, event)
                self.check(False, 0)
            for key, value in [("environment", "prd"), ("rotate_dev_access", "true")]:
                self.configure(job, "workflow_dispatch")
                self.payload["inputs"][key] = value
                self.check(False, 0)
            for index in (1, 2, 3):
                self.configure(job)
                self.fail = index
                self.check(False, index)

    def test_event_boundaries(self):
        for job, event, ref in [(PLAN, "push", BRANCH), (PLAN, "merge_group", BRANCH),
                                (PLAN, "pull_request", QUEUE), (INFRA, "push", "refs/tags/develop"),
                                (INFRA, "merge_group", QUEUE), (INFRA, "workflow_run", BRANCH),
                                (INFRA, "pull_request_target", BRANCH), (INFRA, "pull_request", BRANCH)]:
            self.configure(job, event, ref=ref)
            self.check(False, 0)
        self.configure(PLAN, "pull_request", ref="refs/pull/4/merge")
        self.payload["pull_request"]["head"]["repo"]["full_name"] = "other/repo"
        self.check(False, 0)
        self.configure(PLAN, "merge_group", ref=QUEUE)
        self.payload["merge_group"]["base_ref"] = "refs/heads/main"
        self.check(False, 0)
        for key, value in [("environment", "prd"), ("rotate_dev_access", "true")]:
            self.configure(event="workflow_dispatch")
            self.payload["inputs"][key] = value
            self.check(False, 0)

    def test_fail_before_network(self):
        for key in ["AWS_PROFILE", "AWS_CONFIG_FILE", "AWS_ENDPOINT_URL_STS", "AWS_ACCESS_KEY_ID",
                    "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_ROLE_ARN",
                    "AWS_SHARED_CREDENTIALS_FILE", "http_proxy", "HTTPS_PROXY", "SSL_CERT_FILE",
                    "GITHUB_JOB", "GITHUB_WORKFLOW_REF", "GITHUB_REPOSITORY", "AWS_REGION",
                    "DEPLOY_ENV", "TARGET_ENV", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"]:
            self.configure()
            self.env[key] = "other"
            self.check(False, 0)
        for value in ["", PREFIX+"path/"+auth["APPLY_ROLE"], PREFIX+"serverless-blog-dev-e2e",
                      PREFIX+auth["APPLY_ROLE"]+"\n", self.env["DEV_ROLE_ARN"].replace(ACCOUNT, "2"*12)]:
            self.configure()
            self.env["DEV_ROLE_ARN"] = value
            self.check(False, 0)
        self.env.update(DEV_ROLE_ARN="", AWS_ROLE_ARN=PREFIX+"fixture-plan")
        self.check(False, 0)
        self.configure()
        self.profile.parent.mkdir()
        self.check(False, 0)

    def test_invalid_url_and_bearer(self):
        for url in ["", " "+URL, URL+"\n", URL+"#x", URL+"&audience=x", URL+"&%61udience=",
                    URL.replace("https:", "http:"), URL.replace(".com/", ".com.evil/"),
                    URL.replace(".com/", ".com:81/"), URL.replace("pipelines", "evil@pipelines"),
                    URL.replace("pipelines", "x\\.bad"), URL+"%0d"]:
            self.env["ACTIONS_ID_TOKEN_REQUEST_URL"] = url
            self.check(False, 0)
        self.env["ACTIONS_ID_TOKEN_REQUEST_URL"] = URL
        for bearer in ["", "token\r\nvalue"]:
            self.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"] = bearer
            self.check(False, 0)

    def test_no_redirect(self):
        with patch("urllib.request.OpenerDirector.open") as op:
            op.return_value.__enter__.return_value.status = 302
            with self.assertRaises(ValueError):
                auth["fetch"](object())
            self.assertEqual(op.call_count, 1)

    def test_no_retry_or_fallback(self):
        for index in (1, 2, 3):
            self.fail = index
            self.check(False, index)

    def test_claim_mismatch(self):
        for key in self.claims:
            self.configure()
            self.claims[key] = {"exp": NOW, "nbf": NOW+100, "run_attempt": "1"}.get(key, "other")
            self.check(False, 1)

    def test_sts_mismatch(self):
        for old, new in [(self.session, self.session[:-1]+"1"), (self.user, "bad"),
                         (self.principal, "bad"), (self.claims["sub"], "other"),
                         ("sts.amazonaws.com", "other"), ("fixtureSecret", "x\ny"),
                         ("fixtureAccess", ""), ("fixtureSession+/=", "x y"),
                         (self.expiry(3600), self.expiry(-1)), (self.expiry(3600), self.expiry(7200)),
                         (self.expiry(3600), "bad"), ("</Credentials>", "")]:
            self.configure()
            self.xml = self.xml.replace(old, new)
            self.check(False, 2)
        for key in self.identity:
            self.configure()
            self.identity[key] += "1"
            self.check(False, 3)
            self.assertFalse(self.profile.parent.exists())


if __name__ == "__main__":
    unittest.main()
