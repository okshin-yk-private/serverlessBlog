"""Simulate the protected decision with an in-memory GitHub. No network, no real people.

The start of the waiting job is evaluated from the real expressions in ci-secure.yml.
That GitHub itself evaluates them the same way is not proven here.
"""

import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import re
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

CANARY, QUOTE = "PRIVATE-FIXTURE", "'"
REPO, NAME = "fixture/repo", review.ENVIRONMENT
HEAD, BASE, MERGE, TREE = (digit * 40 for digit in "abcd")
APPLICANT, DECIDER, OTHER = 9000001, 9000002, 9000003
RUN, ENV = "/actions/runs/77", f"/environments/{NAME}"
POLICY, APPROVALS, RULES = f"{ENV}/deployment-branch-policies", f"{RUN}/approvals", "/rules/branches/develop"
DEVELOP, PULL, COMMIT = "/git/ref/heads/develop", "/pulls/5", f"/git/commits/{MERGE}"
COMMITS, BRANCH = f"{PULL}/commits", "/branches/develop"
CI = (SCRIPT.parents[2] / review.WORKFLOW).read_text(encoding="utf8")
PREFLIGHT = "needs.dev-decision-preflight"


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
        PULL: {"state": "open", "commits": 1, "user": user(APPLICANT), "base": {"ref": "develop", "repo": {"full_name": REPO}},
               "head": {"sha": HEAD, "repo": {"full_name": REPO}}},
        COMMITS: [{"sha": HEAD, "author": user(APPLICANT), "committer": user(APPLICANT)}],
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
        BRANCH: {"protected": True, "protection": {"required_status_checks": {
            "enforcement_level": "everyone",
            "checks": [{"context": name, "app_id": 15368} for name in review.core.WORKFLOWS.values()]}}},
    }


def unprotected():
    """What GitHub returns for an Environment that a job reference created."""
    return {"id": 31, "name": NAME, "updated_at": "2026-12-01T00:00:00Z", "can_admins_bypass": True,
            "deployment_branch_policy": None, "protection_rules": []}


class Text(str):
    """GitHub compares strings without case. && and || return an operand, as in Python."""
    __hash__ = str.__hash__

    def __eq__(self, other):
        return self.lower() == other.lower()

    def __ne__(self, other):
        return not self == other


def evaluate(job, key, values, cancelled=False):
    """Evaluate one real expression. Unknown syntax or a context without a value is an error."""
    body = re.search(rf"^  {job}:\n((?:    .*\n|\n)+)", CI, re.M)[1]
    source = re.search(rf"^    {key}: >-\n((?:      .*\n)+)", body, re.M)[1].strip()
    source = source.removeprefix("${{").removesuffix("}}")

    def convert(match):
        word = match[0]
        if word in ("&&", "||", "!", "cancelled", "contains", "format"):
            return {"&&": " and ", "||": " or ", "!": " not "}.get(word, word)
        return f"Text({(word[1:-1] if word[0] == QUOTE else values[word])!r})"

    source = " ".join(re.sub(r"'[^']*'|&&|\|\||!(?!=)|[a-z][\w.-]*", convert, source).split())
    return eval(source, {"__builtins__": {}}, {
        "Text": Text, "cancelled": lambda: cancelled, "contains": lambda text, part: part.lower() in text.lower(),
        "format": lambda text, value: Text(text.replace("{0}", value))})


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
            "DEV_DECISION_CANDIDATE": candidate, "DEV_DECISION_ENVIRONMENT": NAME, **env}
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
        outputs = dict(line.split("=", 1) for line in output.splitlines())
        if phase == "preflight":
            # In every simulated state, only a complete preflight starts the job and names the Environment.
            self.assertEqual(self.begin(outputs, "success" if code == 0 else "failure"), (True, NAME) if code == 0 else (False, ""))
        return code, outputs, text

    def begin(self, outputs, result="success", cancelled=False, **context):
        """Return whether the waiting job starts, and the Environment name that GitHub is given."""
        values = {"github.run_attempt": "1", "github.sha": MERGE, f"{PREFLIGHT}.result": result,
                  **{f"{PREFLIGHT}.outputs.{key}": outputs.get(key, "") for key in ("candidate", "environment")},
                  **{f"github.{key}": value for key, value in context.items()}}
        return bool(evaluate("dev-decision", "if", values, cancelled)), evaluate("dev-decision", "environment", values)

    def wait(self):
        state = configured()
        code, outputs, text = self.run_phase("preflight", state)
        self.assertEqual(code, 0, text)
        self.assertEqual(outputs.keys(), {"candidate", "environment"})
        self.assertIn("判断待ち。" + review.MEANING, text)
        return state, outputs["candidate"]

    def test_wait_approve_recheck(self):
        state, candidate = self.wait()
        self.assertEqual(json.loads(candidate), {
            "pr": 5, "run": 77, "head": HEAD, "base": BASE, "merge": MERGE, "tree": TREE,
            "name": NAME, "environment": [31, 41, 42], "settings": "2026-12-01T00:00:00Z", "queue": 61})
        # Still waiting, then approved by a different person for the same candidate.
        self.assertEqual(self.run_phase("verify", state, candidate)[0], 1)
        state[APPROVALS] = [approval()]
        code, outputs, text = self.run_phase("verify", state, candidate)
        self.assertEqual((code, outputs), (0, {"verified": "true"}))
        self.assertIn("判断済み。" + review.MEANING, text)
        self.assertIn("承認は適用や保守の実施を許可しない", text)
        for result in ("success", "failure", "cancelled", "skipped", ""):  # A rejection is a failure.
            values = {f"{PREFLIGHT}.result": "success", "needs.dev-decision.result": result}
            self.assertEqual(evaluate("dev-decision-recheck", "if", values), result == "success")

    def test_name_needs_every_proof(self):
        _, candidate = self.wait()
        proof = {"candidate": candidate, "environment": NAME}
        self.assertEqual(self.begin(proof), (True, NAME))
        self.assertIs(self.begin(proof, cancelled=True)[0], False)
        # Outputs survive a failed job, and "re-run failed jobs" keeps those of the first attempt.
        for context in (*({"result": value} for value in ("failure", "cancelled", "skipped", "")),
                        *({"run_attempt": value} for value in ("2", "10", "")), {"sha": HEAD}, {"sha": TREE}):
            with self.subTest(context=context):
                self.assertEqual(self.begin(proof, **context), (False, ""))
        for key, values in {
            "environment": ("", "dev", "dev-apply", "prod", "true", "*", f"{NAME}-2", f" {NAME}", f"{NAME}/x", CANARY),
            "candidate": ("", "{}", "null", "true", MERGE, candidate.replace(MERGE, TREE)),
        }.items():
            for value in values:
                with self.subTest(key=key, value=value):
                    self.assertEqual(self.begin({**proof, key: value}), (False, ""))

    def test_forged_name_is_rejected_after_the_wait(self):
        state, candidate = self.wait()
        state[APPROVALS] = [approval()]
        for name in ("", "dev", NAME.upper(), f"{NAME} "):
            self.assertEqual(self.run_phase("verify", state, candidate, DEV_DECISION_ENVIRONMENT=name)[0], 1)

    def test_outputs_are_published_last(self):
        with mock.patch.object(review, "MEANING", mock.MagicMock(__format__=mock.Mock(side_effect=ValueError(CANARY)))):
            code, outputs, _ = self.run_phase("preflight", configured())
        self.assertEqual((code, outputs), (1, {}))
        with self.assertRaises(OSError):
            self.run_phase("preflight", configured(), GITHUB_STEP_SUMMARY=str(self.root))
        self.assertEqual((self.root / "output").read_text(), "")

    def test_unconfigured_stops_before_waiting(self):
        for path, value, words in (
            (ENV, None, "設定なし"), (ENV, unprotected(), "設定不足"), (POLICY, None, "確認できない"),
            (COMMITS, None, "確認できない"), (ENV, review.core.Blocked("GitHub API GET x returned HTTP 403"), "確認できない"),
            (APPROVALS, review.core.Blocked("GitHub API GET x returned HTTP 403"), "確認できない"),
            (RULES, OSError(CANARY), "確認できない"), (RULES, [], "merge queue"), (BRANCH, {"protected": False}, "確認できない"),
            # A token that may not read the protection summary of a branch.
            (BRANCH, {"protected": True}, "確認できない"),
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
            "removed": replace(ENV, None), "created by a reference": replace(ENV, unprotected()), "renamed": put(ENV, "name", value="dev"),
            "admin bypass": put(ENV, "can_admins_bypass", value=True), "bypass unknown": put(ENV, "can_admins_bypass", value=None),
            "self approval": put(ENV, *reviewers, "prevent_self_review", value=False),
            "no reviewer rule": put(ENV, "protection_rules", value=[{"id": 41, "type": "branch_policy"}]),
            "no reviewer": put(ENV, *reviewers, "reviewers", value=[]),
            "team": put(ENV, *reviewers, "reviewers", value=[{"type": "Team", "reviewer": user(DECIDER)}]),
            "bot reviewer": put(ENV, *reviewers, "reviewers", 0, "reviewer", value=user(DECIDER, "Bot")),
            "only the applicant": put(ENV, *reviewers, "reviewers", value=[{"type": "User", "reviewer": user(APPLICANT)}]),
            "unknown rule": lambda state: state[ENV]["protection_rules"].append({"id": 43, "type": "wait_timer"}),
            "duplicate rule": lambda state: state[ENV]["protection_rules"].append(state[ENV]["protection_rules"][1]),
            "any branch": put(ENV, "deployment_branch_policy", value=None),
            "extra ref": put(POLICY, value=2, *("total_count",)), "other ref": put(POLICY, "branch_policies", 0, "name", value="develop"),
            "environment id": put(ENV, "id", value=None), "rule id": put(ENV, "protection_rules", 0, "id", value=CANARY),
            "environment time": put(ENV, "updated_at", value=CANARY),
            # Queue and required checks.
            "queue off": replace(RULES, []), "queue partial": put(RULES, 0, "parameters", "grouping_strategy", value="HEADGREEN"),
            "queue id": put(RULES, 0, "ruleset_id", value=None), "unprotected": put(BRANCH, "protected", value=False),
            "admins exempt": put(BRANCH, "protection", "required_status_checks", "enforcement_level", value="non_admins"),
            "check missing": lambda state: state[BRANCH]["protection"]["required_status_checks"]["checks"].pop(0),
            "check unpinned": put(BRANCH, "protection", "required_status_checks", "checks", 0, "app_id", value=None),
            # People.
            "other applicant": put(RUN, "triggering_actor", value=user(DECIDER)), "author decides": put(PULL, "user", value=user(DECIDER)),
            "unknown author": put(PULL, "user", value=None), "text author": put(PULL, "user", "id", value=str(DECIDER)),
            "zero author": put(PULL, "user", "id", value=0), "boolean author": put(PULL, "user", "id", value=True),
            "commit author decides": put(COMMITS, 0, "author", value=user(DECIDER)),
            "committer decides": put(COMMITS, 0, "committer", value=user(DECIDER)),
            "unlinked commit author": put(COMMITS, 0, "author", value=None), "unlinked committer": put(COMMITS, 0, "committer", value=None),
            "no commits": replace(COMMITS, []), "hidden commits": put(PULL, "commits", value=2),
            "other commits": put(COMMITS, 0, "sha", value=BASE),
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
