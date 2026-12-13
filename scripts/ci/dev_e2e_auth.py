#!/usr/bin/env python3
"""Assume the dedicated DEV E2E role with this job's GitHub OIDC token only.

Used by the post-deploy-e2e-dev job in .github/workflows/deploy.yml instead of
aws-actions/configure-aws-credentials, which logs the AssumedRoleId on success
and, without an OIDC request token, falls back to other credential sources
(docs/dev-e2e-iam.md). This script:

- requires the GitHub OIDC request variables and never looks at any other
  credential source (environment keys, web identity token files, profiles,
  instance metadata). The STS call is unsigned AssumeRoleWithWebIdentity;
- checks the ref, the dedicated role ARN in the DEV account, the GitHub OIDC
  request URL (HTTPS on standard port 443 under .actions.githubusercontent.com
  with no userinfo, fragment, or redirects), the token's audience / subject /
  ref / environment / repository / run before calling STS, and the returned
  assumed-role ARN, subject, audience, and expiration afterwards;
- masks every identifier and secret before anything else is printed, and
  prints only fixed messages (never STS or HTTP error bodies);
- writes the session credentials to a new 0600 file (AWS_SHARED_CREDENTIALS_FILE)
  for the steps that need AWS, instead of exporting them to every later step.
"""

import base64
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

AUDIENCE = "sts.amazonaws.com"
ISSUER = "https://token.actions.githubusercontent.com"
OIDC_HOST_SUFFIX = ".actions.githubusercontent.com"
ENVIRONMENT = "dev-e2e"
REF = "refs/heads/develop"
REGION = "ap-northeast-1"
PROFILE = "dev-e2e"
SESSION_PREFIX = "GitHubActions-E2E-DEV"
DURATION_SECONDS = 1800
STS_NS = "{https://sts.amazonaws.com/doc/2011-06-15/}"
ACCOUNT_SOURCE = Path("scripts/rotate_dev_access.py")
TIMEOUT_SECONDS = 15
_DNS_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_PRINTABLE_ASCII_RE = re.compile(r"^[\x21-\x7e]+$")


class AuthError(Exception):
    """A failure whose message is fixed text that never contains a value."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # never forward the token elsewhere
        raise AuthError("Unexpected redirect during DEV E2E authentication")


def default_opener():
    opener = urllib.request.OpenerDirector()
    for handler in (
        urllib.request.HTTPSHandler(),
        urllib.request.HTTPDefaultErrorHandler(),
        urllib.request.HTTPErrorProcessor(),
        _NoRedirect(),
        urllib.request.UnknownHandler(),
    ):
        opener.add_handler(handler)
    return opener


def validate_oidc_request_url(request_url):
    """Validate the GitHub OIDC request URL and append the STS audience."""
    require(
        isinstance(request_url, str)
        and _PRINTABLE_ASCII_RE.fullmatch(request_url) is not None
        and "\\" not in request_url
        and "#" not in request_url
        and request_url[:8].lower() == "https://",
        "GitHub OIDC request URL is invalid",
    )
    parsed = urllib.parse.urlsplit(request_url)
    try:
        port = parsed.port
    except ValueError:
        port = -1
    require(
        parsed.scheme == "https"
        and parsed.fragment == ""
        and parsed.username is None
        and parsed.password is None
        and "@" not in parsed.netloc
        and "[" not in parsed.netloc
        and "]" not in parsed.netloc
        and port in (None, 443),
        "GitHub OIDC request URL is invalid",
    )
    netloc_parts = parsed.netloc.split(":")
    require(
        len(netloc_parts) == 1 or (len(netloc_parts) == 2 and netloc_parts[1] == "443"),
        "GitHub OIDC request URL is invalid",
    )
    host = netloc_parts[0].lower()
    require(
        parsed.hostname == host
        and len(host) <= 253
        and host.endswith(OIDC_HOST_SUFFIX)
        and parsed.path.startswith("/"),
        "GitHub OIDC request URL is invalid",
    )
    prefix = host[: -len(OIDC_HOST_SUFFIX)]
    require(
        prefix != "" and all(_DNS_LABEL_RE.fullmatch(label) is not None for label in prefix.split(".")),
        "GitHub OIDC request URL is invalid",
    )
    normalized_netloc = f"{host}:443" if len(netloc_parts) == 2 else host
    audience_query = urllib.parse.urlencode({"audience": AUDIENCE})
    query = f"{parsed.query}&{audience_query}" if parsed.query else audience_query
    return urllib.parse.urlunsplit(("https", normalized_netloc, parsed.path, query, ""))


def _parse_utc_timestamp(value):
    require(single_line(value), "AssumeRoleWithWebIdentity returned incomplete credentials")
    normalized = f"{value[:-1]}+00:00" if value.endswith("Z") else value
    try:
        parsed = datetime.fromisoformat(normalized)
    except ValueError:
        raise AuthError("AssumeRoleWithWebIdentity returned incomplete credentials") from None
    require(parsed.tzinfo is not None, "AssumeRoleWithWebIdentity returned incomplete credentials")
    return parsed.astimezone(timezone.utc)


def escape_command_value(value):
    """Escape a value for a GitHub workflow command (::add-mask::)."""
    return value.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def mask(value, out=sys.stdout):
    if value:
        print(f"::add-mask::{escape_command_value(value)}", file=out, flush=True)


def require(condition, message):
    if not condition:
        raise AuthError(message)


def single_line(value):
    return isinstance(value, str) and value != "" and not re.search(r"[\x00-\x1f\x7f]", value)


def expected_account(path=ACCOUNT_SOURCE):
    try:
        found = re.findall(r'^DEV_ACCOUNT = "([0-9]{12})"$', path.read_text(encoding="utf-8"), re.M)
    except OSError:
        found = []
    require(len(found) == 1, "Expected DEV account or E2E role name is not defined")
    return found[0]


def _claims(token):
    parts = token.split(".")
    require(len(parts) == 3 and all(parts), "GitHub OIDC token is malformed")
    try:
        payload = parts[1] + "=" * (-len(parts[1]) % 4)
        claims = json.loads(base64.urlsafe_b64decode(payload.encode("ascii")))
    except (ValueError, UnicodeError):
        raise AuthError("GitHub OIDC token is malformed") from None
    require(isinstance(claims, dict), "GitHub OIDC token is malformed")
    return claims


def _text(node, path):
    found = node.find(path)
    return found.text if found is not None and found.text is not None else ""


def run(env, opener=None, out=sys.stdout, now_fn=None):
    opener = opener or default_opener()
    now_fn = now_fn or (lambda: datetime.now(timezone.utc))

    require(env.get("GITHUB_REF") == REF, "DEV E2E runs only on refs/heads/develop")
    require(env.get("AWS_REGION") == REGION, "DEV E2E authentication requires the DEV region")
    account = expected_account()
    role_name = env.get("DEV_E2E_ROLE_NAME", "")
    require(re.fullmatch(r"[\w+=,.@-]{1,64}", role_name) is not None,
            "Expected DEV account or E2E role name is not defined")
    mask(account, out)
    role_arn = f"arn:aws:iam::{account}:role/{role_name}"
    require(env.get("DEV_E2E_ROLE_ARN") == role_arn,
            "AWS_DEV_E2E_ROLE_ARN is missing or is not the dedicated DEV E2E role")

    repository = env.get("GITHUB_REPOSITORY", "")
    run_id = env.get("GITHUB_RUN_ID", "")
    attempt = env.get("GITHUB_RUN_ATTEMPT", "")
    require(re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository) is not None
            and re.fullmatch(r"[0-9]{1,20}", run_id) is not None
            and re.fullmatch(r"[0-9]{1,5}", attempt) is not None,
            "GitHub run context is incomplete")
    session = f"{SESSION_PREFIX}-{run_id}-{attempt}"
    subject = f"repo:{repository}:environment:{ENVIRONMENT}"

    temp = env.get("RUNNER_TEMP", "")
    target = env.get("AWS_SHARED_CREDENTIALS_FILE", "")
    require(temp != "" and target == str(Path(temp) / "dev-e2e-aws" / "credentials"),
            "AWS_SHARED_CREDENTIALS_FILE must be the job's DEV E2E credentials file")
    require(env.get("AWS_PROFILE") == PROFILE, "AWS_PROFILE must be the DEV E2E profile")

    # GitHub OIDC is mandatory. No other credential source is consulted.
    request_url = env.get("ACTIONS_ID_TOKEN_REQUEST_URL", "")
    request_token = env.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "")
    require(request_url != "" and request_token != "",
            "GitHub OIDC is not available (the job needs id-token: write)")
    mask(request_token, out)
    require(single_line(request_token), "GitHub OIDC request token is invalid")
    oidc_url = validate_oidc_request_url(request_url)
    oidc_request = urllib.request.Request(
        oidc_url,
        headers={"Authorization": f"bearer {request_token}", "Accept": "application/json"},
    )
    try:
        with opener.open(oidc_request, timeout=TIMEOUT_SECONDS) as response:
            token = json.loads(response.read().decode("utf-8")).get("value")
    except AuthError:
        raise
    except Exception:
        raise AuthError("Could not obtain the GitHub OIDC token") from None
    require(single_line(token), "GitHub OIDC token is malformed")
    mask(token, out)

    claims = _claims(token)
    require(claims.get("iss") == ISSUER and claims.get("aud") == AUDIENCE
            and claims.get("sub") == subject and claims.get("ref") == REF
            and claims.get("environment") == ENVIRONMENT
            and claims.get("repository") == repository
            and str(claims.get("run_id")) == run_id
            and str(claims.get("run_attempt")) == attempt,
            "GitHub OIDC token does not match the dev-e2e environment on develop")

    body = urllib.parse.urlencode({
        "Action": "AssumeRoleWithWebIdentity",
        "Version": "2011-06-15",
        "RoleArn": role_arn,
        "RoleSessionName": session,
        "WebIdentityToken": token,
        "DurationSeconds": str(DURATION_SECONDS),
    }).encode("ascii")
    sts_request = urllib.request.Request(
        f"https://sts.{REGION}.amazonaws.com/",
        data=body,
        headers={"Content-Type": "application/x-www-form-urlencoded; charset=utf-8"},
        method="POST",
    )
    try:
        with opener.open(sts_request, timeout=TIMEOUT_SECONDS) as response:
            document = response.read()
    except AuthError:
        raise
    except Exception:
        raise AuthError("AssumeRoleWithWebIdentity was rejected") from None
    try:
        root = ET.fromstring(document)
    except ET.ParseError:
        raise AuthError("AssumeRoleWithWebIdentity returned an unreadable response") from None
    result = root.find(f"{STS_NS}AssumeRoleWithWebIdentityResult")
    require(result is not None, "AssumeRoleWithWebIdentity returned an unreadable response")

    values = {
        "access_key": _text(result, f"{STS_NS}Credentials/{STS_NS}AccessKeyId"),
        "secret_key": _text(result, f"{STS_NS}Credentials/{STS_NS}SecretAccessKey"),
        "session_token": _text(result, f"{STS_NS}Credentials/{STS_NS}SessionToken"),
        "arn": _text(result, f"{STS_NS}AssumedRoleUser/{STS_NS}Arn"),
        "role_id": _text(result, f"{STS_NS}AssumedRoleUser/{STS_NS}AssumedRoleId"),
    }
    for value in values.values():
        mask(value, out)
    require(all(single_line(value) for value in values.values()),
            "AssumeRoleWithWebIdentity returned incomplete credentials")
    require(values["arn"] == f"arn:aws:sts::{account}:assumed-role/{role_name}/{session}"
            and values["role_id"].endswith(f":{session}")
            and _text(result, f"{STS_NS}SubjectFromWebIdentityToken") == subject
            and _text(result, f"{STS_NS}Audience") == AUDIENCE,
            "AWS principal is not the dedicated DEV E2E role session")
    expiration = _parse_utc_timestamp(_text(result, f"{STS_NS}Credentials/{STS_NS}Expiration"))
    require(expiration > now_fn(), "AssumeRoleWithWebIdentity returned expired credentials")

    directory = Path(target).parent
    try:
        directory.mkdir(mode=0o700)
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except OSError:
        raise AuthError("DEV E2E credentials file already exists or cannot be created") from None
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(
            f"[{PROFILE}]\n"
            f"aws_access_key_id = {values['access_key']}\n"
            f"aws_secret_access_key = {values['secret_key']}\n"
            f"aws_session_token = {values['session_token']}\n"
        )
    print("✓ Assumed the dedicated DEV E2E role with GitHub OIDC", file=out, flush=True)


def main():
    try:
        run(dict(os.environ))
    except AuthError as error:
        print(f"❌ {error}", file=sys.stderr, flush=True)
        return 1
    except Exception:  # never print a traceback that could carry a value
        print("❌ DEV E2E authentication failed", file=sys.stderr, flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
