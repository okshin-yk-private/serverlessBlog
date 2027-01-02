"""Simulate the protected decision with an in-memory GitHub. No network, no real people."""

import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

SCRIPT = Path(__file__).with_name("dev_plan_review.py")
spec = importlib.util.spec_from_file_location("dev_plan_review", SCRIPT)
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)

CANARY = "PRIVATE-FIXTURE"
REPO, NAME = "fixture/repo", review.ENVIRONMENT
HEAD, BASE, MERGE, TREE = (digit * 40 for digit in "abcd")
APPLICANT, DECIDER, OTHER = 9000001, 9000002, 9000003
RUN, ENV = "/actions/runs/77", f"/environments/{NAME}"
POLICY, APPROVALS, RULES = f"{ENV}/deployment-branch-policies", f"{RUN}/approvals", "/rules/branches/develop"
DEVELOP, PULL, COMMIT = "/git/ref/heads/develop", "/pulls/5", f"/git/commits/{MERGE}"


def user(number, kind="User"):
    return {"id": number, "type": kind, "login": CANARY}


def approval(number=DECIDER, state="approved", env=31, **extra):
    return {"state": state, "comment": CANARY, "user": user(number), "environments": [{"id": env, "name": NAME}], **extra}


def configured():
    """Every setting this path needs. None of it exists in the real repository."""
    return {
        RUN: {"id": 77, "event": "pull_request", "head_sha": HEAD, "run_attempt": 1, "path": review.WORKFLOW,
              "created_at": (datetime.now(timezone.utc) - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
              "actor": user(APPLICANT), "triggering_actor": user(APPLICANT)},
        PULL: {"state": "open", "user": user(APPLICANT), "base": {"ref": "develop", "repo": {"full_name": REPO}},
               "head": {"sha": HEAD, "repo": {"full_name": REPO}}},
        DEVELOP: {"object": {"sha": BASE}},
        COMMIT: {"tree": {"sha": TREE}, "parents": [{"sha": BASE}, {"sha": HEAD}]},
        ENV: {"id": 31, "name": NAME, "updated_at": "2026-12-01T00:00:00Z", "can_admins_bypass": False,
              "deployment_branch_policy": {"protected_branches": False, "custom_branch_policies": True},
              "protection_rules": [
                  {"id": 41, "type": "branch_policy"},
                  {"id": 42, "type": "required_reviewers", "prevent_self_review": True,
                   "reviewers": [{"type": "User", "reviewer": user(DECIDER)}]}]},
        POLICY: {"total_count": 1, "branch_policies": [{"id": 51, "name": "refs/pull/*/merge"}]},
        APPROVALS: [],
        RULES: [{"type": "merge_queue", "ruleset_id": 61, "parameters": {"grouping_strategy": "ALLGREEN"}}],
        "/branches/develop": {"protected": True, "protection": {"required_status_checks": {
            "enforcement_level": "everyone",
            "checks": [{"context": name, "app_id": 15368} for name in review.core.WORKFLOWS.values()]}}},
    }


class API:
    def __init__(self, state):
        self.state = state

    def __call__(self, path):  # A method or body argument would fail here: reads only.
        value = self.state.get(path)
        if isinstance(value, Exception):
            raise value
        if value is None:
            raise review.core.Blocked(f"GitHub API GET {path} returned HTTP 404")
        return copy.deepcopy(value)

    pages = __call__


def put(path, *keys, value):
    """Change one value in the simulated GitHub."""
    def apply(state):
        target = state[path]
        for key in keys[:-1]:
            target = target[key]
        target[keys[-1]] = value
    return apply


def replace(path, value):
    return lambda state: state.__setitem__(path, value)


class Review(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.event = {"pull_request": {"number": 5, "head": {"sha": HEAD}}, "sender": user(APPLICANT)}

    def run_phase(self, phase, state, candidate="", **env):
        """Return the exit code, outputs and public text of the real entry point."""
        for name in ("output", "summary"):
            (self.root / name).write_text("")
        (self.root / "event").write_text(json.dumps(self.event))
        env = {
            "GITHUB_REPOSITORY": REPO, "GITHUB_REF": "refs/pull/5/merge", "GITHUB_RUN_ID": "77", "GITHUB_RUN_ATTEMPT": "1",
            "GITHUB_EVENT_NAME": "pull_request", "GITHUB_SHA": MERGE, "GITHUB_ACTOR_ID": str(APPLICANT), "GH_TOKEN": CANARY,
            "GITHUB_WORKFLOW_REF": f"{REPO}/{review.WORKFLOW}@refs/pull/5/merge", "GITHUB_EVENT_PATH": str(self.root / "event"),
            "GITHUB_OUTPUT": str(self.root / "output"), "GITHUB_STEP_SUMMARY": str(self.root / "summary"),
            "DEV_DECISION_CANDIDATE": candidate, **env}
        stream = io.TextIOWrapper(io.BytesIO(), encoding="utf8")
        with mock.patch.dict(os.environ, env, clear=True), contextlib.redirect_stdout(stream), \
                mock.patch.object(review.core, "GitHub", lambda repository, token: API(state)):
            code = review.main(phase)
        stream.flush()
        text = stream.buffer.getvalue().decode("utf8")
        output = (self.root / "output").read_text()
        self.assertEqual((self.root / "summary").read_text(), text)
        for private in (CANARY, str(APPLICANT), str(DECIDER), str(OTHER)):
            self.assertNotIn(private, text + output)
        self.assertEqual(code == 0, bool(output))
        self.assertEqual(code == 0, "停止" not in text)
        return code, output.rstrip("\n").partition("=")[2], text

    def wait(self):
        state = configured()
        code, candidate, text = self.run_phase("preflight", state)
        self.assertEqual(code, 0, text)
        self.assertIn("判断待ち。" + review.MEANING, text)
        return state, candidate

    def test_wait_approve_recheck(self):
        state, candidate = self.wait()
        self.assertEqual(json.loads(candidate), {
            "pr": 5, "run": 77, "head": HEAD, "base": BASE, "merge": MERGE, "tree": TREE,
            "environment": [31, 41, 42], "settings": "2026-12-01T00:00:00Z", "queue": 61})
        # Still waiting, then approved by a different person for the same candidate.
        self.assertEqual(self.run_phase("verify", state, candidate)[0], 1)
        state[APPROVALS] = [approval()]
        code, verified, text = self.run_phase("verify", state, candidate)
        self.assertEqual((code, verified), (0, "true"))
        self.assertIn("判断済み。" + review.MEANING, text)
        self.assertIn("承認は適用や保守の実施を許可しない", text)

    def test_unconfigured_stops_before_waiting(self):
        for path, value, words in (
            (ENV, None, "設定なし"), (POLICY, None, "確認できない"),
            (ENV, review.core.Blocked("GitHub API GET x returned HTTP 403"), "確認できない"),
            (APPROVALS, review.core.Blocked("GitHub API GET x returned HTTP 403"), "確認できない"),
            (RULES, OSError(CANARY), "確認できない"), (RULES, [], "merge queue"), ("/branches/develop", {"protected": False}, "確認できない"),
        ):
            with self.subTest(path=path, value=value):
                code, _, text = self.run_phase("preflight", {**configured(), path: value})
                self.assertEqual(code, 1)
                self.assertIn(words, text)

    def test_approval_history(self):
        state, candidate = self.wait()
        for reviews in (
            [approval(state="rejected")], [approval(APPLICANT)], [approval(OTHER)], [approval(), approval()],
            [approval(state="rejected"), approval()], [approval(env=32)], [approval(environments=[])],
            [approval(environments=[{"id": 31, "name": "dev"}])],
            [approval(environments=[{"id": 31, "name": NAME}, {"id": 1, "name": "dev"}])],
            [approval(user=user(DECIDER, "Bot"))], [approval(user=None)], [{}], {}, None,
        ):
            with self.subTest(reviews=reviews):
                self.assertEqual(self.run_phase("verify", {**state, APPROVALS: reviews}, candidate)[0], 1)
        # A decision recorded before this run could ask for one is never reused.
        self.assertEqual(self.run_phase("preflight", {**state, APPROVALS: [approval()]})[0], 1)
        for other in ("", "{}", "null", candidate.replace(HEAD, BASE), candidate.replace("77", "78")):
            self.assertEqual(self.run_phase("verify", {**state, APPROVALS: [approval()]}, other)[0], 1)

    def test_changes_stop_before_and_after_the_wait(self):
        old = (datetime.now(timezone.utc) - timedelta(hours=25)).strftime("%Y-%m-%dT%H:%M:%SZ")
        reviewers = ("protection_rules", 1)
        cases = {
            # Candidate, base, run and expiry.
            "new head": put(PULL, "head", "sha", value=BASE), "closed": put(PULL, "state", value="closed"),
            "retargeted": put(PULL, "base", "ref", value="main"), "fork": put(PULL, "head", "repo", "full_name", value="other/repo"),
            "base moved": put(DEVELOP, "object", "sha", value=TREE), "other merge": put(COMMIT, "parents", value=[{"sha": HEAD}, {"sha": BASE}]),
            "no tree": put(COMMIT, "tree", "sha", value=CANARY), "expired": put(RUN, "created_at", value=old),
            "future run": put(RUN, "created_at", value="2999-01-01T00:00:00Z"), "attempt": put(RUN, "run_attempt", value=2),
            "other run": put(RUN, "id", value=78), "other event": put(RUN, "event", value="push"),
            "other run head": put(RUN, "head_sha", value=BASE), "other workflow": put(RUN, "path", value=".github/workflows/deploy.yml"),
            # Decision settings.
            "removed": replace(ENV, None), "renamed": put(ENV, "name", value="dev"),
            "admin bypass": put(ENV, "can_admins_bypass", value=True), "bypass unknown": put(ENV, "can_admins_bypass", value=None),
            "self approval": put(ENV, *reviewers, "prevent_self_review", value=False),
            "no reviewer rule": put(ENV, "protection_rules", value=[{"id": 41, "type": "branch_policy"}]),
            "no reviewer": put(ENV, *reviewers, "reviewers", value=[]),
            "team": put(ENV, *reviewers, "reviewers", value=[{"type": "Team", "reviewer": user(DECIDER)}]),
            "only the applicant": put(ENV, *reviewers, "reviewers", value=[{"type": "User", "reviewer": user(APPLICANT)}]),
            "unknown rule": lambda state: state[ENV]["protection_rules"].append({"id": 43, "type": "wait_timer"}),
            "duplicate rule": lambda state: state[ENV]["protection_rules"].append(state[ENV]["protection_rules"][1]),
            "any branch": put(ENV, "deployment_branch_policy", value=None),
            "extra ref": put(POLICY, value=2, *("total_count",)), "other ref": put(POLICY, "branch_policies", 0, "name", value="develop"),
            "environment id": put(ENV, "id", value=None), "rule id": put(ENV, "protection_rules", 0, "id", value=CANARY),
            "environment time": put(ENV, "updated_at", value=CANARY),
            # Queue and required checks.
            "queue off": replace(RULES, []), "queue partial": put(RULES, 0, "parameters", "grouping_strategy", value="HEADGREEN"),
            "queue id": put(RULES, 0, "ruleset_id", value=None), "unprotected": put("/branches/develop", "protected", value=False),
            "admins exempt": put("/branches/develop", "protection", "required_status_checks", "enforcement_level", value="non_admins"),
            "check missing": lambda state: state["/branches/develop"]["protection"]["required_status_checks"]["checks"].pop(0),
            "check unpinned": put("/branches/develop", "protection", "required_status_checks", "checks", 0, "app_id", value=None),
            # People.
            "other applicant": put(RUN, "triggering_actor", value=user(DECIDER)), "author decides": put(PULL, "user", value=user(DECIDER)),
            "unknown author": put(PULL, "user", value=None), "text author": put(PULL, "user", "id", value=str(DECIDER)),
            "zero author": put(PULL, "user", "id", value=0), "boolean author": put(PULL, "user", "id", value=True),
        }
        waiting, candidate = self.wait()
        for name, change in cases.items():
            for phase in ("preflight", "verify"):
                with self.subTest(name=name, phase=phase):
                    state = copy.deepcopy(waiting)
                    if phase == "verify":
                        state[APPROVALS] = [approval()]
                    change(state)
                    self.assertEqual(self.run_phase(phase, state, candidate)[0], 1)
        # Valid settings that changed while waiting also need a new decision.
        for change in (put(ENV, "updated_at", value="2026-12-02T00:00:00Z"), put(ENV, "protection_rules", 0, "id", value=44),
                       put(RULES, 0, "ruleset_id", value=62)):
            state = copy.deepcopy(waiting)
            change(state)
            self.assertEqual(self.run_phase("preflight", state)[0], 0)
            state[APPROVALS] = [approval()]
            self.assertEqual(self.run_phase("verify", state, candidate)[0], 1)

    def test_context(self):
        state, candidate = self.wait()
        state[APPROVALS] = [approval()]
        for patch in (
            {"GITHUB_RUN_ATTEMPT": "2"}, {"GITHUB_EVENT_NAME": "merge_group"}, {"GITHUB_EVENT_NAME": "push"},
            {"GITHUB_REF": "refs/heads/develop"}, {"GITHUB_REF": "refs/pull/6/merge"}, {"GITHUB_SHA": HEAD},
            {"GITHUB_RUN_ID": "78"}, {"GITHUB_RUN_ID": "../77"}, {"GITHUB_ACTOR_ID": str(DECIDER)}, {"GITHUB_ACTOR_ID": ""},
            {"GITHUB_WORKFLOW_REF": f"{REPO}/.github/workflows/other.yml@refs/pull/5/merge"}, {"GITHUB_REPOSITORY": "other/repo"},
            {"GITHUB_REF": "refs/heads/x", "GITHUB_WORKFLOW_REF": f"{REPO}/{review.WORKFLOW}@refs/heads/x"},
        ):
            with self.subTest(patch=patch):
                self.assertEqual(self.run_phase("verify", state, candidate, **patch)[0], 1)
        self.event["sender"] = user(DECIDER)
        self.assertEqual(self.run_phase("verify", state, candidate)[0], 1)
        for phase in ("", "approve"):
            self.assertEqual(self.run_phase(phase, state)[0], 1)

    def test_isolated_entry_point(self):
        for args in ([], ["preflight"], ["verify"], ["verify", CANARY]):
            result = subprocess.run([sys.executable, "-IS", str(SCRIPT), *args], capture_output=True, encoding="utf8", timeout=10,
                                    stdin=subprocess.DEVNULL, env={"GITHUB_EVENT_PATH": "/dev/null", "LC_ALL": "C"})
            self.assertEqual((result.returncode, result.stderr), (1, ""))
            self.assertIn("停止", result.stdout)
            self.assertNotIn(CANARY, result.stdout)


if __name__ == "__main__":
    unittest.main()
