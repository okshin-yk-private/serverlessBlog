#!/usr/bin/env python3
"""GitHub-hosted DEV Plan and Deploy jobs only. Never use the default AWS chain."""

import base64
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess
import sys
import time
from datetime import datetime
from urllib import parse, request
import xml.etree.ElementTree as ET

REGION = "ap-northeast-1"
ENDPOINT = f"https://sts.{REGION}.amazonaws.com/"
ISSUER = "https://token.actions.githubusercontent.com"
AUDIENCE = "sts.amazonaws.com"
DURATION = 3600
NS = "{https://sts.amazonaws.com/doc/2011-06-15/}"
# SHA-256 of exact UTF-8 owner/repo:id and root-path Plan role name (no newline).
# Public pins for drift detection, not secrets or substitutes for IAM trust.
REPO_PIN = "2ca15da0f80acbf1fb66c55fe9413c3a05d95d0f7fe94df958a599a02fbaa3f2"
PLAN_PIN = "56fe90045aa3bbfe23321bca2a7c5694c24530e9649ef07571c3a539cdfa0b83"
APPLY_ROLE = "serverless-blog-dev-apply"
SITE_ROLE = "serverless-blog-dev-site"
PLAN = "terraform-plan-dev"
# The job fixes the purpose, manual component and OIDC environment. No caller
# input selects which role a job can use.
JOBS = {
    PLAN: ("plan", None, "dev"),
    "deploy-infrastructure-dev": ("infra", "infrastructure", "dev-apply"),
    "build-frontend-admin": ("admin-build", "frontend", "dev-site"),
    "deploy-admin-dev": ("admin-pub", "frontend", "dev-site"),
    "build-astro": ("astro-build", "astro", "dev-site"),
    "deploy-astro-dev": ("astro-pub", "astro", "dev-site"),
}


def require(condition):
    if not condition:
        raise ValueError("DEV contract rejected")


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def unique(items):
    require(len(items) == len(dict(items)))
    return dict(items)


def context(env):
    job = env["GITHUB_JOB"]
    purpose, component, environment = JOBS[job]
    require(env.get("DEV_SITE_PURPOSE") == (purpose if environment == "dev-site" else None))
    repo, repo_id = env["GITHUB_REPOSITORY"], env["GITHUB_REPOSITORY_ID"]
    require(digest(f"{repo}:{repo_id}") == REPO_PIN)
    event, ref = env["GITHUB_EVENT_NAME"], env["GITHUB_REF"]
    payload = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_bytes())
    if job == PLAN:
        workflow = "ci-secure.yml"
        if event == "pull_request":
            pr = payload["pull_request"]
            require(pr["head"]["repo"]["full_name"] == repo and pr["base"]["ref"] == "develop")
            require(re.fullmatch(r"refs/pull/[1-9][0-9]*/merge", ref))
        else:
            require(event == "merge_group")
            group = payload["merge_group"]
            require(group["base_ref"] == "refs/heads/develop" and group["head_ref"] == ref)
            require(re.fullmatch(r"refs/heads/gh-readonly-queue/develop/pr-[1-9][0-9]*-[a-f0-9]+", ref))
    else:
        workflow = "deploy.yml"
        require(ref == "refs/heads/develop" and event in ("push", "workflow_dispatch"))
        require(env["TARGET_ENV"] == "dev" and env["DEPLOY_ENV"] == environment)
        if event == "workflow_dispatch":
            inputs = payload["inputs"]
            require(inputs["environment"] == "dev" and inputs["components"] in ("all", component))
            require(inputs.get("rotate_dev_access", "false") == "false")

    workflow_ref = f"{repo}/.github/workflows/{workflow}@{ref}"
    require(env["GITHUB_WORKFLOW_REF"] == workflow_ref)
    run, attempt = env["GITHUB_RUN_ID"], env["GITHUB_RUN_ATTEMPT"]
    require(re.fullmatch("[1-9][0-9]{0,19}", run) and re.fullmatch("[1-9][0-9]{0,4}", attempt))
    return f"dev-{purpose}-{run}-{attempt}", {
        "iss": ISSUER, "aud": AUDIENCE, "sub": f"repo:{repo}:environment:{environment}",
        "repository": repo, "repository_id": repo_id, "repository_owner": repo.split("/")[0],
        "environment": environment, "ref": ref, "event_name": event, "workflow_ref": workflow_ref,
        "sha": env["GITHUB_SHA"], "run_id": run, "run_attempt": attempt,
    }


def role(env):
    source = Path("scripts/rotate_dev_access.py").read_text(encoding="utf8")
    account, = re.findall(r'^DEV_ACCOUNT = "([0-9]{12})"$', source, re.M)
    prefix = f"arn:aws:iam::{account}:role/"
    arn = env["DEV_ROLE_ARN"]
    require(arn.startswith(prefix))
    name = arn[len(prefix):]
    require(re.fullmatch(r"[a-zA-Z0-9+=,.@_-]{1,64}", name))
    job = env["GITHUB_JOB"]
    if job == PLAN:
        require(digest(name) == PLAN_PIN)
    else:
        environment = JOBS[job][2]
        require(name == {"dev-apply": APPLY_ROLE, "dev-site": SITE_ROLE}[environment])
    return account, name, arn


def oidc_url(url):
    # Validate before urlsplit can normalize whitespace. Never forward the bearer
    # header to a redirect, proxy, non-standard port or an alternate audience.
    require(re.fullmatch(r"https://[!-~]+", url) and not set("#\\@") & set(url))
    parts = parse.urlsplit(url)
    require(re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+"
                         r"actions\.githubusercontent\.com(?::443)?", parts.netloc))
    require(parts.path.startswith("/") and len(parts.path) > 1)
    require(not re.search(r"%(?:0[ad]|00)", url, re.I))
    params = parse.parse_qsl(parts.query, keep_blank_values=True)
    require(all(key.lower() != "audience" for key, _ in params))
    return parts._replace(query=parse.urlencode(params + [("audience", AUDIENCE)])).geturl()


def fetch(req):
    opener = request.OpenerDirector()
    opener.add_handler(request.HTTPSHandler())
    with opener.open(req, timeout=15) as response:
        require(response.status == 200)
        return response.read()


def oidc(env, expected):
    bearer = env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]
    require(re.fullmatch(r"[!-~]+", bearer))
    req = request.Request(oidc_url(env["ACTIONS_ID_TOKEN_REQUEST_URL"]),
                          headers={"Authorization": f"Bearer {bearer}", "Accept": "application/json"})
    token = json.loads(fetch(req), object_pairs_hook=unique)["value"]
    require(re.fullmatch(r"[\w-]+\.[\w-]+\.[\w-]+", token, re.ASCII))
    # Fail early on context drift. STS, not this decoder, verifies the signature.
    part = token.split(".")[1]
    claims = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)),
                        object_pairs_hook=unique)
    require(all(claims[key] == value for key, value in expected.items()))
    require(type(claims["exp"]) is int and type(claims["nbf"]) is int)
    require(claims["nbf"] <= time.time() < claims["exp"])
    return token


def assume(arn, session, token, subject, principal):
    body = parse.urlencode({
        "Action": "AssumeRoleWithWebIdentity", "Version": "2011-06-15",
        "RoleArn": arn, "RoleSessionName": session, "WebIdentityToken": token,
        "DurationSeconds": DURATION,
    }).encode("ascii")
    root = ET.fromstring(fetch(request.Request(ENDPOINT, data=body)))
    require(root.tag == NS + "AssumeRoleWithWebIdentityResponse")
    result, = root.findall(NS + "AssumeRoleWithWebIdentityResult")

    def field(path):
        node, = result.findall("/".join(NS + name for name in path.split("/")))
        require(len(node) == 0 and re.fullmatch(r"[!-~]+", node.text))
        return node.text

    require(field("Audience") == AUDIENCE and field("SubjectFromWebIdentityToken") == subject)
    require(field("AssumedRoleUser/Arn") == principal)
    user = field("AssumedRoleUser/AssumedRoleId")
    require(re.fullmatch(r"AROA[A-Z0-9]+:" + re.escape(session), user))
    expiry = field("Credentials/Expiration")
    require(expiry.endswith("Z"))
    seconds = datetime.fromisoformat(expiry[:-1] + "+00:00").timestamp() - time.time()
    require(2100 < seconds <= DURATION + 60)
    values = {
        "aws_access_key_id": field("Credentials/AccessKeyId"),
        "aws_secret_access_key": field("Credentials/SecretAccessKey"),
        "aws_session_token": field("Credentials/SessionToken"),
    }
    require(all(re.fullmatch(r"[a-zA-Z0-9/+=]+", v) for v in values.values()))
    return user, values


PROFILE_DIR = "dev-job-aws"
# Keep the default config and instance metadata disabled after revocation.
PROFILE_VARS = ("AWS_PROFILE", "AWS_SHARED_CREDENTIALS_FILE", "DEV_AUTH_SCOPE")
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def runner_temp(env):
    raw = env["RUNNER_TEMP"]
    require(re.fullmatch(r"/[a-zA-Z0-9_./-]+", raw))
    path = Path(raw)
    require(path != Path("/") and str(path.resolve(strict=True)) == raw and path.is_dir())
    return path


def append_command(env, key, text):
    # Runner command files are outside the profile and must not be links.
    path = Path(env[key])
    root = runner_temp(env)
    require(path.is_relative_to(root) and not path.is_relative_to(root / PROFILE_DIR))
    require(path.resolve(strict=True) == path)
    with os.fdopen(os.open(path, os.O_APPEND | os.O_WRONLY | os.O_NOFOLLOW), "a", encoding="utf8") as f:
        info = os.fstat(f.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        f.write(text)


@contextmanager
def directory_fd(path, parent=None):
    fd = os.open(path, DIRECTORY, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def scope_for(env, info, nonce):
    # Bind the auth step output to this job, attempt and actual directory.
    job = env["GITHUB_JOB"]
    require(job in JOBS)
    return digest(f"{job}:{env['GITHUB_RUN_ID']}:{env['GITHUB_RUN_ATTEMPT']}:"
                  f"{info.st_dev}:{info.st_ino}:{nonce}")


def erase(parent, fd):
    # Remove the profile first, even if a CLI left unexpected files. All
    # descendant operations are relative to the opened directory, never HOME.
    require(shutil.rmtree.avoids_symlink_attacks)
    try:
        os.unlink("credentials", dir_fd=fd)
    except FileNotFoundError:
        pass
    # Preserve the ownership marker until all other entries are gone so
    # always() can retry a partially failed in-step cleanup.
    for name in sorted(os.listdir(fd), key=lambda entry: entry.startswith(".owner-")):
        if stat.S_ISDIR(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
            shutil.rmtree(name, dir_fd=fd)
        else:
            os.unlink(name, dir_fd=fd)
    require(os.path.samestat(os.fstat(fd), os.stat(PROFILE_DIR, dir_fd=parent, follow_symlinks=False)))
    os.rmdir(PROFILE_DIR, dir_fd=parent)


def cleanup(env):
    try:
        scope = env.get("DEV_AUTH_SCOPE", "")
        profile = env.get("AWS_SHARED_CREDENTIALS_FILE", "")
        if not scope:
            # No profile was issued (e.g. checkout or OIDC failed).
            require(not profile and not env.get("AWS_PROFILE"))
            return
        require(re.fullmatch("[0-9a-f]{32}:[0-9a-f]{64}", scope))
        nonce, binding = scope.split(":")
        root = runner_temp(env)
        with directory_fd(root) as parent:
            if not os.path.lexists(root / PROFILE_DIR):
                # Astro already removed its profile before building.
                require(not profile and not env.get("AWS_PROFILE"))
                return
            with directory_fd(PROFILE_DIR, parent) as fd:
                require(binding == scope_for(env, os.fstat(fd), nonce))
                marker = os.stat(".owner-" + nonce, dir_fd=fd, follow_symlinks=False)
                require(stat.S_ISREG(marker.st_mode) and marker.st_nlink == 1)
                erase(parent, fd)
                # A substituted reference never selects a deletion target.
                require(profile == str(root / PROFILE_DIR / "credentials"))
    finally:
        append_command(env, "GITHUB_ENV", "".join(f"{name}=\n" for name in PROFILE_VARS))


def verify_and_publish(env, directory, account, principal, user, values):
    target = directory / "credentials"
    settings = {
        "AWS_PROFILE": "dev-job", "AWS_SHARED_CREDENTIALS_FILE": str(target),
        "AWS_CONFIG_FILE": "/dev/null", "AWS_EC2_METADATA_DISABLED": "true",
        "AWS_DEFAULT_REGION": REGION,
    }
    with directory_fd(directory.parent) as parent:
        os.mkdir(PROFILE_DIR, mode=0o700, dir_fd=parent)
        with directory_fd(PROFILE_DIR, parent) as fd:
            try:
                nonce = secrets.token_hex(16)
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
                os.close(os.open(".owner-" + nonce, flags, 0o600, dir_fd=fd))
                scope = nonce + ":" + scope_for(env, os.fstat(fd), nonce)
                append_command(env, "GITHUB_OUTPUT", f"scope={scope}\n")
                with os.fdopen(os.open("credentials", flags, 0o600, dir_fd=fd), "w") as f:
                    f.write("[dev-job]\n")
                    for key, value in values.items():
                        f.write(f"{key} = {value}\n")
                # The CLI can populate HOME even for GetCallerIdentity. Dispose
                # of that separate tree immediately, before publishing anything.
                os.mkdir("cli-home", mode=0o700, dir_fd=fd)
                result = subprocess.run(
                    ["aws", "sts", "get-caller-identity", "--region", REGION,
                     "--endpoint-url", ENDPOINT, "--output", "json", "--no-cli-pager"],
                    env={"PATH": env["PATH"], "HOME": str(directory / "cli-home"), **settings},
                    timeout=30, check=True, capture_output=True,
                )
                shutil.rmtree("cli-home", dir_fd=fd)
                identity = json.loads(result.stdout, object_pairs_hook=unique)
                require(identity == {"Account": account, "Arn": principal, "UserId": user})
                if env["GITHUB_JOB"] == "build-astro":
                    # Also revoke within this DEV build, before starting Bun.
                    settings["DEV_AUTH_SCOPE"] = scope
                append_command(env, "GITHUB_ENV", "".join(f"{k}={v}\n" for k, v in settings.items()))
            except BaseException:
                erase(parent, fd)
                raise


def authenticate(env):
    require(env["AWS_REGION"] == REGION)
    for key, value in env.items():
        key = key.upper()
        if key.startswith("AWS_") and key != "AWS_REGION":
            require(key == "AWS_DEFAULT_REGION" and value == REGION)
        require(key not in {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "BOTO_CONFIG",
                            "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "SSLKEYLOGFILE"})
    directory = runner_temp(env) / PROFILE_DIR
    require(not os.path.lexists(directory))
    session, expected = context(env)
    account, name, arn = role(env)
    principal = f"arn:aws:sts::{account}:assumed-role/{name}/{session}"
    token = oidc(env, expected)
    user, values = assume(arn, session, token, expected["sub"], principal)
    verify_and_publish(env, directory, account, principal, user, values)


def main(args=()):
    try:
        if args == ["--cleanup"]:
            cleanup(os.environ)
        else:
            require(not args)
            authenticate(os.environ)
    except Exception:
        print("DEV profile cleanup failed" if args else "DEV OIDC authentication failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
