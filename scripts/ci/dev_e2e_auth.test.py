#!/usr/bin/env python3
"""Tests for dev_e2e_auth.py. Every value is fictitious; nothing leaves the process."""

import base64
import importlib.util
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("dev_e2e_auth", HERE / "dev_e2e_auth.py")
auth = importlib.util.module_from_spec(spec)
spec.loader.exec_module(auth)

ACCOUNT = "111122223333"
OTHER_ACCOUNT = "444455556666"
ROLE = "serverless-blog-dev-e2e"
REPO = "example-owner/example-repo"
RUN_ID = "1234567890"
ATTEMPT = "2"
SESSION = f"GitHubActions-E2E-DEV-{RUN_ID}-{ATTEMPT}"
SUBJECT = f"repo:{REPO}:environment:dev-e2e"
REQUEST_TOKEN = "fixture-request-token-value"
ACCESS_KEY = "fixture-access-key-id"
SECRET_KEY = "fixture/secret+access%key"
SESSION_TOKEN = "fixture-session-token-value"
ROLE_ID = f"AROAFIXTUREROLEID0001:{SESSION}"


def jwt(**overrides):
    claims = {
        "iss": "https://token.actions.githubusercontent.com",
        "aud": "sts.amazonaws.com",
        "sub": SUBJECT,
        "ref": "refs/heads/develop",
        "environment": "dev-e2e",
        "repository": REPO,
        "run_id": RUN_ID,
        "run_attempt": ATTEMPT,
    }
    claims.update(overrides)
    encode = lambda data: base64.urlsafe_b64encode(json.dumps(data).encode()).decode().rstrip("=")
    return f"{encode({'alg': 'RS256'})}.{encode(claims)}.fixture-signature"


def sts_xml(arn=None, role_id=ROLE_ID, subject=SUBJECT, audience="sts.amazonaws.com",
            access_key=ACCESS_KEY, secret=SECRET_KEY, expiration=None):
    arn = arn or f"arn:aws:sts::{ACCOUNT}:assumed-role/{ROLE}/{SESSION}"
    if expiration is None:
        expiration = (datetime.now(timezone.utc) + timedelta(minutes=30)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return f"""<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleWithWebIdentityResult>
    <SubjectFromWebIdentityToken>{subject}</SubjectFromWebIdentityToken>
    <Audience>{audience}</Audience>
    <AssumedRoleUser><Arn>{arn}</Arn><AssumedRoleId>{role_id}</AssumedRoleId></AssumedRoleUser>
    <Credentials>
      <AccessKeyId>{access_key}</AccessKeyId>
      <SecretAccessKey>{secret}</SecretAccessKey>
      <SessionToken>{SESSION_TOKEN}</SessionToken>
      <Expiration>{expiration}</Expiration>
    </Credentials>
  </AssumeRoleWithWebIdentityResult>
</AssumeRoleWithWebIdentityResponse>""".encode()


class Response:
    def __init__(self, body):
        self.body = body

    def read(self):
        return self.body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class FakeOpener:
    """Answers the OIDC request and STS call; records what was sent."""

    def __init__(self, token=None, sts=None, oidc_error=None, sts_error=None):
        self.token = jwt() if token is None else token
        self.sts = sts_xml() if sts is None else sts
        self.oidc_error = oidc_error
        self.sts_error = sts_error
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        if request.full_url.startswith("https://sts."):
            if self.sts_error:
                raise self.sts_error
            return Response(self.sts)
        if self.oidc_error:
            raise self.oidc_error
        return Response(json.dumps({"value": self.token}).encode())


class AuthTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)
        (self.root / "scripts").mkdir()
        (self.root / "scripts" / "rotate_dev_access.py").write_text(
            f'PREFIX = "/serverless-blog/dev"\nDEV_ACCOUNT = "{ACCOUNT}"\n')
        self.cwd = os.getcwd()
        os.chdir(self.root)
        self.temp = self.root / "runner-temp"
        self.temp.mkdir()
        self.credentials = self.temp / "dev-e2e-aws" / "credentials"

    def tearDown(self):
        os.chdir(self.cwd)
        self.dir.cleanup()

    def env(self, **overrides):
        env = {
            "GITHUB_REF": "refs/heads/develop",
            "AWS_REGION": "ap-northeast-1",
            "DEV_E2E_ROLE_NAME": ROLE,
            "DEV_E2E_ROLE_ARN": f"arn:aws:iam::{ACCOUNT}:role/{ROLE}",
            "GITHUB_REPOSITORY": REPO,
            "GITHUB_RUN_ID": RUN_ID,
            "GITHUB_RUN_ATTEMPT": ATTEMPT,
            "RUNNER_TEMP": str(self.temp),
            "AWS_SHARED_CREDENTIALS_FILE": str(self.credentials),
            "AWS_PROFILE": "dev-e2e",
            "ACTIONS_ID_TOKEN_REQUEST_URL": (
                "https://pipelinesghubeus13.actions.githubusercontent.com/"
                "fixture-plan/_apis/distributedtask/hubs/Actions/plans/1/jobs/1/idtoken?api-version=2.0"
            ),
            "ACTIONS_ID_TOKEN_REQUEST_TOKEN": REQUEST_TOKEN,
        }
        env.update(overrides)
        return {k: v for k, v in env.items() if v is not None}

    def run_auth(self, env, opener):
        out = io.StringIO()
        try:
            auth.run(env, opener=opener, out=out)
            error = None
        except auth.AuthError as caught:
            error = str(caught)
        text = out.getvalue()
        visible = "\n".join(l for l in text.splitlines() if not l.startswith("::add-mask::"))
        masks = [l for l in text.splitlines() if l.startswith("::add-mask::")]
        return error, visible + "\n" + (error or ""), masks

    def assert_nothing_disclosed(self, visible):
        for value in (ACCOUNT, OTHER_ACCOUNT, "arn:aws", "AROA", ACCESS_KEY, SECRET_KEY,
                      SESSION_TOKEN, REQUEST_TOKEN, "fixture-signature", "fixture-detail"):
            self.assertNotIn(value, visible)

    def test_success_uses_only_oidc_and_writes_a_private_file(self):
        opener = FakeOpener()
        error, visible, masks = self.run_auth(self.env(
            AWS_ACCESS_KEY_ID="fixture-env-key", AWS_SECRET_ACCESS_KEY="fixture-env-secret",
            AWS_WEB_IDENTITY_TOKEN_FILE="/nonexistent/token"), opener)
        self.assertIsNone(error)
        self.assertIn("Assumed the dedicated DEV E2E role", visible)
        self.assert_nothing_disclosed(visible)
        oidc, sts = opener.requests
        self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(oidc.full_url).query)["audience"],
                         ["sts.amazonaws.com"])
        self.assertEqual(oidc.get_header("Authorization"), f"bearer {REQUEST_TOKEN}")
        self.assertEqual(sts.full_url, "https://sts.ap-northeast-1.amazonaws.com/")
        self.assertIsNone(sts.get_header("Authorization"))  # unsigned: no credential chain
        form = urllib.parse.parse_qs(sts.data.decode())
        self.assertEqual(form["Action"], ["AssumeRoleWithWebIdentity"])
        self.assertEqual(form["RoleArn"], [f"arn:aws:iam::{ACCOUNT}:role/{ROLE}"])
        self.assertEqual(form["RoleSessionName"], [SESSION])
        self.assertEqual(form["DurationSeconds"], ["1800"])
        self.assertNotIn("fixture-env", sts.data.decode())
        # every identifier and secret is masked; % is escaped for the workflow command
        for value in (ACCOUNT, REQUEST_TOKEN, ACCESS_KEY, SESSION_TOKEN, ROLE_ID,
                      f"arn:aws:sts::{ACCOUNT}:assumed-role/{ROLE}/{SESSION}"):
            self.assertIn(f"::add-mask::{value}", masks)
        self.assertIn("::add-mask::fixture/secret+access%25key", masks)
        mode = stat.S_IMODE(self.credentials.stat().st_mode)
        self.assertEqual(mode, 0o600)
        self.assertEqual(stat.S_IMODE(self.credentials.parent.stat().st_mode), 0o700)
        content = self.credentials.read_text()
        self.assertTrue(content.startswith("[dev-e2e]\n"))
        self.assertIn(f"aws_session_token = {SESSION_TOKEN}", content)

    def assert_rejected(self, env, opener, message, sts_called=False):
        error, visible, _ = self.run_auth(env, opener)
        self.assertIsNotNone(error)
        self.assertIn(message, error)
        self.assert_nothing_disclosed(visible)
        self.assertFalse(self.credentials.exists())
        called = any(r.full_url.startswith("https://sts.") for r in opener.requests)
        self.assertEqual(called, sts_called)
        return opener

    def test_missing_oidc_fails_without_any_other_source(self):
        for missing in ("ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"):
            opener = self.assert_rejected(
                self.env(**{missing: None}, AWS_ACCESS_KEY_ID="fixture-env-key",
                         AWS_SECRET_ACCESS_KEY="fixture-env-secret",
                         AWS_WEB_IDENTITY_TOKEN_FILE="/nonexistent/token"),
                FakeOpener(), "GitHub OIDC is not available")
            self.assertEqual(opener.requests, [])

    def test_valid_github_oidc_request_urls_are_accepted(self):
        cases = [
            (
                "https://a.actions.githubusercontent.com/token",
                "https://a.actions.githubusercontent.com/token?audience=sts.amazonaws.com",
            ),
            (
                "https://Pipelines.EastUs.ACTIONS.GITHUBUSERCONTENT.COM:443/custom/oidc",
                "https://pipelines.eastus.actions.githubusercontent.com:443/custom/oidc?audience=sts.amazonaws.com",
            ),
            (
                "https://run-1.actions.githubusercontent.com/oidc?api-version=2.0&foo=bar",
                "https://run-1.actions.githubusercontent.com/oidc?api-version=2.0&foo=bar&audience=sts.amazonaws.com",
            ),
        ]
        for raw_url, expected_url in cases:
            with self.subTest(raw_url=raw_url):
                self.credentials.unlink(missing_ok=True)
                if self.credentials.parent.exists():
                    self.credentials.parent.rmdir()
                opener = FakeOpener()
                error, _, _ = self.run_auth(self.env(ACTIONS_ID_TOKEN_REQUEST_URL=raw_url), opener)
                self.assertIsNone(error)
                self.assertEqual(opener.requests[0].full_url, expected_url)

    def test_non_github_or_malformed_request_url_is_refused_without_requests(self):
        bad_urls = [
            "https://fixture.invalid/token?api-version=2.0",
            "https://actions.githubusercontent.com/token",
            "https://evilactions.githubusercontent.com/token",
            "https://actions.githubusercontent.com.evil.invalid/token",
            "https://token.actions.githubusercontent.com.evil.invalid/token",
            "https://.actions.githubusercontent.com/token",
            "https://a..actions.githubusercontent.com/token",
            "https://-a.actions.githubusercontent.com/token",
            "https://a-.actions.githubusercontent.com/token",
            "https://a_b.actions.githubusercontent.com/token",
            "https://a.actions.githubusercontent.com./token",
            f"https://{'a' * 64}.actions.githubusercontent.com/token",
            f"https://{'a' * 60}.{'b' * 60}.{'c' * 60}.{'d' * 60}.actions.githubusercontent.com/token",
            "https://a.actions.githubusercontent.com:8443/token",
            "https://a.actions.githubusercontent.com:80/token",
            "https://a.actions.githubusercontent.com:/token",
            "https://a.actions.githubusercontent.com:0443/token",
            "https://a.actions.githubusercontent.com:abc/token",
            "https://user@a.actions.githubusercontent.com/token",
            "https://user:pass@a.actions.githubusercontent.com/token",
            "https://@a.actions.githubusercontent.com/token",
            "https://a.actions.githubusercontent.com@evil.invalid/token",
            "https://a.actions.githubusercontent.com/token#fragment",
            "https://a.actions.githubusercontent.com/token#",
            "https://a.actions.githubusercontent.com\\@evil.invalid/token",
            "https://a.actions.githubusercontent.com",
            "http://a.actions.githubusercontent.com/token",
            "file:///etc/passwd",
            "https://[2001:db8::1]/token",
            "https://a.actions.githubusercontent.com/t\nx",
            "https://a.actions.githubusercontent.com/t\rx",
            "https://a.actions.githubusercontent.com/t\x00x",
            "https://a.actions.githubusercontent.com/t x",
            " https://a.actions.githubusercontent.com/token",
            "https://\uff41.actions.githubusercontent.com/token",
        ]
        for url in bad_urls:
            with self.subTest(url=url):
                opener = self.assert_rejected(self.env(ACTIONS_ID_TOKEN_REQUEST_URL=url), FakeOpener(),
                                              "GitHub OIDC request URL is invalid")
                self.assertEqual(opener.requests, [])

    def test_malformed_request_token_is_refused_before_request(self):
        for bad_token in (f"{REQUEST_TOKEN}\r\nX-Injected: 1", f"{REQUEST_TOKEN}\x00x"):
            with self.subTest(bad_token=bad_token):
                error, visible, masks = self.run_auth(
                    self.env(ACTIONS_ID_TOKEN_REQUEST_TOKEN=bad_token),
                    FakeOpener(),
                )
                self.assertEqual(error, "GitHub OIDC request token is invalid")
                self.assert_nothing_disclosed(visible)
                self.assertNotIn("X-Injected", visible)
                self.assertFalse(self.credentials.exists())
                self.assertTrue(any(m.startswith("::add-mask::") for m in masks))

    def test_default_opener_allows_only_https_without_proxy_or_redirects(self):
        with patch.dict(os.environ, {
            "HTTP_PROXY": "http://127.0.0.1:9999",
            "HTTPS_PROXY": "http://127.0.0.1:9999",
            "ALL_PROXY": "http://127.0.0.1:9999",
        }):
            opener = auth.default_opener()
        handler_types = [type(h) for h in opener.handlers]
        self.assertIn(urllib.request.HTTPSHandler, handler_types)
        self.assertIn(urllib.request.UnknownHandler, handler_types)
        self.assertIn(auth._NoRedirect, handler_types)
        for forbidden in (
            urllib.request.ProxyHandler,
            urllib.request.HTTPHandler,
            urllib.request.FileHandler,
            urllib.request.FTPHandler,
            urllib.request.DataHandler,
        ):
            self.assertNotIn(forbidden, handler_types)
        self.assertEqual(sorted(opener.handle_open.keys()), ["https", "unknown"])
        with self.assertRaises(urllib.error.URLError):
            opener.open("http://a.actions.githubusercontent.com/token")

    def test_ref_role_account_and_context_are_checked_before_any_request(self):
        cases = [
            (dict(GITHUB_REF="refs/heads/main"), "runs only on refs/heads/develop"),
            (dict(GITHUB_REF="refs/tags/v1"), "runs only on refs/heads/develop"),
            (dict(DEV_E2E_ROLE_ARN=""), "AWS_DEV_E2E_ROLE_ARN is missing"),
            (dict(DEV_E2E_ROLE_ARN=f"arn:aws:iam::{ACCOUNT}:role/GitHubActions-Deploy-Dev-Role"),
             "AWS_DEV_E2E_ROLE_ARN is missing"),
            (dict(DEV_E2E_ROLE_ARN=f"arn:aws:iam::{OTHER_ACCOUNT}:role/{ROLE}"),
             "AWS_DEV_E2E_ROLE_ARN is missing"),
            (dict(DEV_E2E_ROLE_ARN=f"arn:aws:iam::{ACCOUNT}:role/path/{ROLE}"),
             "AWS_DEV_E2E_ROLE_ARN is missing"),
            (dict(AWS_REGION="us-east-1"), "requires the DEV region"),
            (dict(GITHUB_RUN_ATTEMPT=""), "run context is incomplete"),
            (dict(AWS_SHARED_CREDENTIALS_FILE="/tmp/elsewhere"), "credentials file"),
            (dict(AWS_PROFILE="default"), "AWS_PROFILE"),
        ]
        for overrides, message in cases:
            with self.subTest(overrides=overrides):
                opener = self.assert_rejected(self.env(**overrides), FakeOpener(), message)
                self.assertEqual(opener.requests, [])

    def test_token_claims_must_match_dev_e2e_on_develop(self):
        for claim, value in (("aud", "sigstore"), ("sub", f"repo:{REPO}:environment:dev"),
                             ("ref", "refs/heads/feature"), ("environment", "dev"),
                             ("repository", "other/repo"), ("run_attempt", "1"),
                             ("iss", "https://fixture.invalid")):
            with self.subTest(claim=claim):
                self.assert_rejected(self.env(), FakeOpener(token=jwt(**{claim: value})),
                                     "does not match the dev-e2e environment")
        for token in ("not-a-jwt", "a.b", "a..c", "a.%%%.c", "x\ny.z.w"):
            self.assert_rejected(self.env(), FakeOpener(token=token), "malformed")

    def test_http_and_sts_errors_print_only_fixed_text(self):
        body = io.BytesIO(f"arn:aws:sts::{OTHER_ACCOUNT}:assumed-role/x/y fixture-detail".encode())
        http_error = urllib.error.HTTPError("https://sts.invalid", 403, "Forbidden", {}, body)
        self.assert_rejected(self.env(), FakeOpener(oidc_error=urllib.error.URLError("fixture-detail")),
                             "Could not obtain the GitHub OIDC token")
        self.assert_rejected(self.env(), FakeOpener(sts_error=http_error),
                             "AssumeRoleWithWebIdentity was rejected", sts_called=True)
        self.assert_rejected(self.env(), FakeOpener(sts=b"<oops fixture-detail"),
                             "unreadable response", sts_called=True)

    def test_returned_principal_must_be_this_session_of_the_dedicated_role(self):
        bad = [
            dict(arn=f"arn:aws:sts::{ACCOUNT}:assumed-role/GitHubActions-Deploy-Dev-Role/{SESSION}"),
            dict(arn=f"arn:aws:sts::{OTHER_ACCOUNT}:assumed-role/{ROLE}/{SESSION}"),
            dict(arn=f"arn:aws:sts::{ACCOUNT}:assumed-role/{ROLE}/GitHubActions-E2E-DEV-{RUN_ID}-1"),
            dict(role_id="AROAFIXTUREROLEID0001:other-session"),
            dict(subject=f"repo:{REPO}:environment:dev"),
            dict(audience="sigstore"),
        ]
        for overrides in bad:
            with self.subTest(overrides=overrides):
                self.assert_rejected(self.env(), FakeOpener(sts=sts_xml(**overrides)),
                                     "not the dedicated DEV E2E role session", sts_called=True)
        for overrides in (dict(access_key=""), dict(secret="line1\nline2"),
                          dict(expiration=""), dict(expiration="not-a-date"),
                          dict(expiration="2030-01-01T00:00:00")):
            self.assert_rejected(self.env(), FakeOpener(sts=sts_xml(**overrides)),
                                 "incomplete credentials", sts_called=True)
        past = (datetime.now(timezone.utc) - timedelta(seconds=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        self.assert_rejected(self.env(), FakeOpener(sts=sts_xml(expiration=past)),
                             "expired credentials", sts_called=True)

    def test_existing_credentials_file_is_never_reused(self):
        self.credentials.parent.mkdir(mode=0o700)
        self.credentials.write_text("[dev-e2e]\nfixture-old\n")
        error, visible, _ = self.run_auth(self.env(), FakeOpener())
        self.assertIn("already exists", error)
        self.assertEqual(self.credentials.read_text(), "[dev-e2e]\nfixture-old\n")

    def test_redirects_are_not_followed(self):
        handler = auth._NoRedirect()
        with self.assertRaises(auth.AuthError):
            handler.redirect_request(None, None, 302, "Found", {}, "https://elsewhere.invalid")

    def test_command_line_failure_prints_one_fixed_line(self):
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GITHUB_REF": "refs/heads/develop",
               "AWS_REGION": "ap-northeast-1", "DEV_E2E_ROLE_NAME": ROLE,
               "DEV_E2E_ROLE_ARN": f"arn:aws:iam::{ACCOUNT}:role/{ROLE}",
               "GITHUB_REPOSITORY": REPO, "GITHUB_RUN_ID": RUN_ID, "GITHUB_RUN_ATTEMPT": ATTEMPT,
               "RUNNER_TEMP": str(self.temp), "AWS_SHARED_CREDENTIALS_FILE": str(self.credentials),
               "AWS_PROFILE": "dev-e2e", "AWS_ACCESS_KEY_ID": "fixture-env-key"}
        result = subprocess.run([sys.executable, "-I", str(HERE / "dev_e2e_auth.py")], cwd=self.root,
                                env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 1)
        visible = "\n".join(l for l in (result.stdout + result.stderr).splitlines()
                            if not l.startswith("::add-mask::"))
        self.assertEqual(visible.strip(), "❌ GitHub OIDC is not available (the job needs id-token: write)")
        self.assertNotIn("Traceback", result.stderr)
        self.assertFalse(self.credentials.exists())


if __name__ == "__main__":
    unittest.main()
