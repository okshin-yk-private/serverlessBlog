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
import unittest.mock
from datetime import datetime, timedelta, timezone

SCRIPT = Path(__file__).with_name("dev_plan_review.py")
spec = importlib.util.spec_from_file_location("dev_plan_review", SCRIPT)
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)

CANARY, QUOTE = "PRIVATE-FIXTURE", "'"
REPO, NAME = "fixture/repo", review.ENVIRONMENT
HEAD, BASE, MERGE, TREE = (digit * 40 for digit in "abcd")
APPLICANT, DECIDER, OTHER = 9000001, 9000002, 9000003
RUN, ENV, RULESET = "/actions/runs/77", f"/environments/{NAME}", "/rulesets/61"
POLICY, APPROVALS, RULES = f"{ENV}/deployment-branch-policies", f"{RUN}/approvals", "/rules/branches/develop"
DEVELOP, PULL, COMMIT = "/git/ref/heads/develop", "/pulls/5", f"/git/commits/{MERGE}"
COMMITS, BRANCH = f"{PULL}/commits", "/branches/develop"
CI = (SCRIPT.parents[2] / review.WORKFLOW).read_text(encoding="utf8")
PREFLIGHT, NAMED = "needs.dev-decision-preflight", "needs.dev-decision-name"


def user(number, kind="User"):
    return {"id": number, "type": kind, "login": CANARY}


def approval(number=DECIDER, state="approved", env=31, **extra):
    return {"state": state, "comment": CANARY, "user": user(number), "environments": [{"id": env, "name": NAME}], **extra}


def configured():
    """Every setting and read access this path needs. None of it is known to exist in reality."""
    # Both API paths report the same parameters: a change of them appears in both.
    merge_queue = {"type": "merge_queue", "parameters": {
        "grouping_strategy": "ALLGREEN", "max_entries_to_merge": 1, "check_response_timeout_minutes": 60}}
    return {
        RUN: {"id": 77, "event": "pull_request", "head_sha": HEAD, "run_attempt": 1, "path": review.WORKFLOW,
              "created_at": (datetime.now(timezone.utc) - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
              "actor": user(APPLICANT), "triggering_actor": user(APPLICANT)},
        PULL: {"state": "open", "commits": 1, "user": user(APPLICANT), "mergeable": True, "merge_commit_sha": MERGE,
               "base": {"ref": "develop", "sha": BASE, "repo": {"full_name": REPO}},
               "head": {"sha": HEAD, "repo": {"full_name": REPO}}},
        COMMITS: [{"sha": HEAD, "author": user(APPLICANT), "committer": user(APPLICANT)}],
        DEVELOP: {"object": {"sha": BASE}},
        COMMIT: {"sha": MERGE, "tree": {"sha": TREE}, "parents": [{"sha": BASE}, {"sha": HEAD}]},
        ENV: {"id": 31, "name": NAME, "updated_at": "2026-12-01T00:00:00Z", "can_admins_bypass": False,
              "deployment_branch_policy": {"protected_branches": False, "custom_branch_policies": True},
              "protection_rules": [
                  {"id": 41, "type": "branch_policy"},
                  {"id": 42, "type": "required_reviewers", "prevent_self_review": True,
                   "reviewers": [{"type": "User", "reviewer": user(DECIDER)}]}]},
        POLICY: {"total_count": 1, "branch_policies": [{"id": 51, "name": "refs/pull/*/merge", "type": "branch"}]},
        APPROVALS: [],
        RULES: [{**merge_queue, "ruleset_id": 61, "ruleset_source_type": "Repository", "ruleset_source": REPO}],
        # bypass_actors is the part that the token of this workflow is not expected to get.
        RULESET: {"id": 61, "target": "branch", "enforcement": "active", "updated_at": "2026-12-01T00:00:00.000+09:00",
                  "conditions": {"ref_name": {"include": ["refs/heads/develop"], "exclude": []}},
                  "rules": [merge_queue], "bypass_actors": [], "current_user_can_bypass": "never"},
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
        if word in ("&&", "||", "!", "cancelled", "startsWith", "format"):
            return {"&&": " and ", "||": " or ", "!": " not "}.get(word, word)
        return f"Text({(word[1:-1] if word[0] == QUOTE else values[word])!r})"

    source = " ".join(re.sub(r"'[^']*'|&&|\|\||!(?!=)|[a-z][\w.-]*", convert, source).split("\n"))
    return eval(source, {"__builtins__": {}}, {
        "Text": Text, "cancelled": lambda: cancelled, "startsWith": lambda text, part: text.lower().startswith(part.lower()),
        "format": lambda text, *values: Text(text.format(*values))})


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
        self.event = {"pull_request": {"number": 5, "head": {"sha": HEAD}, "base": {"sha": BASE}}, "sender": user(APPLICANT)}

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
        with unittest.mock.patch.dict(os.environ, env, clear=True), contextlib.redirect_stdout(stream), \
                unittest.mock.patch.object(review.core, "GitHub", lambda repository, token: API(state)):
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
            self.assertEqual(self.start(outputs.get("candidate", ""), "success" if code == 0 else "failure"),
                             (True, NAME) if code == 0 else (False, ""))
        return code, outputs, text

    def start(self, candidate, result="success", cancelled=False, **env):
        """Follow a finished preflight through the real conditions and the real script to the waiting job."""
        named, outputs = "skipped", {}
        if evaluate("dev-decision-name", "if", {"github.run_attempt": env.get("GITHUB_RUN_ATTEMPT", "1"), f"{PREFLIGHT}.result": result}, cancelled):
            code, outputs, _ = self.run_phase("name", {}, candidate, **env)
            named = "success" if code == 0 else "failure"
        return self.begin(candidate, outputs, result, named, cancelled)

    def begin(self, candidate, named, result="success", named_result="success", cancelled=False, **context):
        """Return whether the waiting job starts, and the Environment name that GitHub is given."""
        values = {"github.run_attempt": "1", "github.run_id": "77", "github.sha": MERGE,
                  "github.event.pull_request.number": "5", "github.event.pull_request.base.sha": BASE,
                  "github.event.pull_request.head.sha": HEAD,
                  f"{PREFLIGHT}.result": result, f"{PREFLIGHT}.outputs.candidate": candidate, f"{NAMED}.result": named_result,
                  **{f"{NAMED}.outputs.{key}": named.get(key, "") for key in ("candidate", "environment")},
                  **{f"github.{key}": value for key, value in context.items()}}
        return bool(evaluate("dev-decision", "if", values, cancelled)), evaluate("dev-decision", "environment", values)

    def wait(self):
        state = configured()
        code, outputs, text = self.run_phase("preflight", state)
        self.assertEqual(code, 0, text)
        self.assertEqual(outputs.keys(), {"candidate"})  # The preflight never names the Environment.
        self.assertIn("判断待ち。" + review.MEANING, text)
        return state, outputs["candidate"]

    def test_wait_approve_recheck(self):
        state, candidate = self.wait()
        found = json.loads(candidate)
        self.assertRegex(found.pop("conditions"), "^[0-9a-f]{64}$")
        created = datetime.fromisoformat(state[RUN]["created_at"])
        self.assertEqual(found, {
            "name": NAME, "pr": 5, "run": 77, "base": BASE, "head": HEAD, "merge": MERGE, "tree": TREE, "commits": 1,
            "created": state[RUN]["created_at"], "expires": (created + timedelta(hours=24)).strftime("%Y-%m-%dT%H:%M:%SZ"), "complete": True})
        # Still waiting, then approved by a different person for the same candidate.
        self.assertEqual(self.run_phase("verify", state, candidate)[0], 1)
        state[APPROVALS] = [approval()]
        code, outputs, text = self.run_phase("verify", state, candidate)
        self.assertEqual((code, outputs), (0, {"verified": "true"}))
        self.assertIn("判断済み。" + review.MEANING, text)
        # The approval reports a finished maintenance. It neither allows an apply nor the maintenance.
        for words in ("保守が別経路で完了したことを、承認者が実施者とは独立に確認した記録", "承認は適用や保守の実施を許可しない",
                      "待機は自動で終わらず、期限後の承認は再確認で止まる"):
            self.assertIn(words, text)
        for result in ("success", "failure", "cancelled", "skipped", ""):  # A rejection is a failure.
            for job in (PREFLIGHT, NAMED, "needs.dev-decision"):
                values = {f"{PREFLIGHT}.result": "success", f"{NAMED}.result": "success", "needs.dev-decision.result": "success",
                          f"{job}.result": result}
                self.assertEqual(evaluate("dev-decision-recheck", "if", values), result == "success")

    def test_name_needs_every_proof(self):
        _, candidate = self.wait()
        fields = json.loads(candidate)
        render = lambda value: json.dumps(value, separators=(",", ":"))
        self.assertEqual(self.start(candidate), (True, NAME))
        # Without the run, a successful preflight or an attempt of its own, nothing names the Environment.
        for stop in ({"cancelled": True}, *({"result": value} for value in ("failure", "cancelled", "skipped", "")),
                     *({"GITHUB_RUN_ATTEMPT": value} for value in ("2", "10", "")), {"GITHUB_SHA": HEAD}, {"GITHUB_RUN_ID": "78"},
                     {"GITHUB_RUN_ID": "7"}, {"GITHUB_EVENT_NAME": "merge_group"}):
            with self.subTest(stop=stop):
                self.assertEqual(self.start(candidate, **stop), (False, ""))
        damaged = [
            # Every single part lost, empty or changed, next to an otherwise complete candidate.
            *(render({k: v for k, v in fields.items() if k != key}) for key in fields),
            *(render({**fields, key: value}) for key in fields for value in (None, "", 0, False, CANARY, [fields[key]])),
            *(candidate.replace(value, "e" * 40) for value in (MERGE, BASE, HEAD)), render({**fields, "pr": 6}), render({**fields, "run": 78}),
            "", "{}", "null", "true", MERGE, f'{{"merge":"{MERGE}"}}', f'{{"merge":"{MERGE}","complete":true}}', candidate[:-1],
            candidate + " ", " " + candidate, candidate + candidate,
            # Times that do not exist, or that do not belong together.
            *(render({**fields, key: value}) for key in ("created", "expires") for value in (
                "0000-00-00T00:00:00Z", "2026-02-30T00:00:00Z", "2026-01-01T00:00:00Z", "2999-01-01T00:00:00Z")),
        ]
        for other in damaged:
            with self.subTest(other=other):
                self.assertEqual(self.start(other), (False, ""))
                # Lost after the check of the whole candidate, in only one of the two copies.
                for received, checked in ((other, candidate), (candidate, other)):
                    self.assertEqual(self.begin(received, {"candidate": checked, "environment": NAME}), (False, ""))
        proof = {"candidate": candidate, "environment": NAME}
        self.assertEqual(self.begin(candidate, proof), (True, NAME))
        # A cancellation after that is visible only to "if": the job does not start.
        self.assertIs(self.begin(candidate, proof, cancelled=True)[0], False)
        # Outputs survive a failed job, and "re-run failed jobs" keeps those of the first attempt.
        for context in (*({key: value} for key in ("result", "named_result") for value in ("failure", "cancelled", "skipped", "")),
                        *({"run_attempt": value} for value in ("2", "10", "")), {"sha": HEAD}, {"sha": TREE}, {"run_id": "78"},
                        {"run_id": "7"}, {"event.pull_request.number": "6"}, {"event.pull_request.number": ""},
                        {"event.pull_request.base.sha": TREE}, {"event.pull_request.head.sha": BASE}):
            with self.subTest(context=context):
                self.assertEqual(self.begin(candidate, proof, **context), (False, ""))
        for name in ("", "dev", "dev-apply", "prod", "true", "*", f"{NAME}-2", f" {NAME}", f"{NAME}/x", CANARY):
            self.assertEqual(self.begin(candidate, {**proof, "environment": name}), (False, ""))

    def test_forged_name_is_rejected_after_the_wait(self):
        state, candidate = self.wait()
        state[APPROVALS] = [approval()]
        for name in ("", "dev", NAME.upper(), f"{NAME} "):
            self.assertEqual(self.run_phase("verify", state, candidate, DEV_DECISION_ENVIRONMENT=name)[0], 1)

    def test_outputs_are_published_last(self):
        unreadable = unittest.mock.MagicMock(__format__=unittest.mock.Mock(side_effect=ValueError(CANARY)))
        with unittest.mock.patch.object(review, "MEANING", unreadable):
            code, outputs, _ = self.run_phase("preflight", configured())
        self.assertEqual((code, outputs), (1, {}))
        with self.assertRaises(OSError):
            self.run_phase("preflight", configured(), GITHUB_STEP_SUMMARY=str(self.root))
        self.assertEqual((self.root / "output").read_text(), "")

    def test_only_a_complete_candidate_is_published(self):
        _, candidate = self.wait()
        fields = json.loads(candidate)
        render = lambda value: json.dumps(value, separators=(",", ":"))
        self.assertEqual(render(fields), candidate)
        self.assertTrue(review.CANDIDATE.fullmatch(candidate))
        for key in fields:
            for other in ({k: v for k, v in fields.items() if k != key}, {**fields, key: None}, {**fields, key: CANARY}):
                self.assertFalse(review.CANDIDATE.fullmatch(render(other)), key)
        for other in (render({**fields, "extra": 1}), candidate + "\nenvironment=dev", " " + candidate, json.dumps(fields)):
            self.assertFalse(review.CANDIDATE.fullmatch(other))
        # An unexpected form of any value that GitHub returns stops before the wait.
        for path, keys, value in (
            (COMMIT, ("tree", "sha"), CANARY), (COMMIT, ("tree", "sha"), TREE.upper()), (ENV, ("id",), 0), (ENV, ("id",), "31"),
            (ENV, ("protection_rules", 0, "id"), -1), (POLICY, ("branch_policies", 0, "id"), None), (POLICY, ("total_count",), True),
            (RUN, ("run_attempt",), True), (RUN, ("run_attempt",), "1"), (RUN, ("run_attempt",), None), (RUN, ("id",), 77.0),
            (PULL, ("commits",), True), (PULL, ("commits",), "1"), (COMMITS, (0, "sha"), None), (COMMITS, (0, "sha"), HEAD.upper()),
            *((path, (key,), value) for path, key in ((ENV, "updated_at"), (RULESET, "updated_at"), (RUN, "created_at")) for value in (
                None, 0, "", CANARY, "0" * 20, "2026-12-01", "0000-00-00T00:00:00Z", "2026-02-30T00:00:00Z", "2026-12-01T24:00:01Z",
                "2026-12-01T00:00:00", "2026-12-01 00:00:00Z", "2999-01-01T00:00:00Z")),
        ):
            with self.subTest(path=path, keys=keys, value=value):
                state = configured()
                put(path, *keys, value=value)(state)
                self.assertEqual(self.run_phase("preflight", state)[0], 1)

    def test_unconfigured_stops_before_waiting(self):
        forbidden = review.core.Blocked("GitHub API GET x returned HTTP 403")
        for path, value, words in (
            (ENV, None, "設定なし"), (ENV, unprotected(), "設定不足"), (POLICY, None, "確認できない"),
            (COMMITS, None, "確認できない"), (ENV, forbidden, "確認できない"), (APPROVALS, forbidden, "確認できない"),
            (RULESET, forbidden, "確認できない"), (RULESET, None, "確認できない"),
            (RULES, OSError(CANARY), "確認できない"), (RULES, [], "merge queue"), (BRANCH, {"protected": False}, "確認できない"),
            # A token that may not read the protection summary of a branch.
            (BRANCH, {"protected": True}, "確認できない"),
            # Stopped before an ID is used in a URL, and before a rule can hide another one.
            *((RULES, [{**configured()[RULES][0], "ruleset_id": value}], "停止: develop の必須 merge queue を確認できない")
              for value in (None, 0, -61, True, 61.0, "61")),
            (ENV, {**configured()[ENV], "protection_rules": 2 * configured()[ENV]["protection_rules"]}, "設定不足"),
        ):
            with self.subTest(path=path, value=value):
                code, _, text = self.run_phase("preflight", {**configured(), path: value})
                self.assertEqual(code, 1)
                self.assertIn(words, text)

    def test_unprovable_queue_disables_the_path(self):
        # What a token without write access to the ruleset gets: no list, and an
        # answer about the token itself. Complete settings elsewhere do not help.
        for phase in ("preflight", "verify"):
            state, candidate = self.wait()
            state[APPROVALS] = [approval()] if phase == "verify" else []
            del state[RULESET]["bypass_actors"]
            for environment in (state[ENV], None, unprotected()):
                code, outputs, text = self.run_phase(phase, {**state, ENV: environment}, candidate)
                self.assertEqual((code, outputs), (1, {}))
                self.assertIn("停止: 無効: merge queue を迂回できる主体の有無を、このトークンの権限では証明できない", text)
        for change in (put(RULESET, "bypass_actors", value=[{"actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always"}]),
                       put(RULESET, "bypass_actors", value=None), put(RULESET, "current_user_can_bypass", value="always"),
                       put(RULESET, "current_user_can_bypass", value="pull_requests_only")):
            state = configured()
            change(state)
            self.assertIn("停止: 無効: merge queue を迂回できる主体がいる", self.run_phase("preflight", state)[2])

    def test_approval_history(self):
        state, candidate = self.wait()
        for reviews in (
            [approval(state="rejected")], [approval(APPLICANT)], [approval(OTHER)], [approval(), approval()],
            [approval(state="rejected"), approval()], [approval(env=32)], [approval(environments=[])],
            [approval(environments=[{"id": 31, "name": "dev"}])],
            [approval(environments=[{"id": 31, "name": NAME}, {"id": 1, "name": "dev"}])],
            [approval(user=user(DECIDER, "Bot"))], [approval(user={"id": DECIDER})], [approval(user=None)], [{}], {}, None,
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
            "base moved": put(DEVELOP, "object", "sha", value=TREE),
            # A merge commit for the new develop, while the pull request still reports the old base.
            "stale base": lambda state: (state[DEVELOP]["object"].update(sha=TREE), state[COMMIT]["parents"][0].update(sha=TREE)),
            "other merge": put(COMMIT, "parents", value=[{"sha": HEAD}, {"sha": BASE}]),
            "other commit": put(COMMIT, "sha", value=TREE), "one parent": put(COMMIT, "parents", value=[{"sha": HEAD}]),
            # What the pull request itself reports now, also when it is not known yet.
            "reported merge": put(PULL, "merge_commit_sha", value=TREE), "no reported merge": put(PULL, "merge_commit_sha", value=None),
            "reported base": put(PULL, "base", "sha", value=TREE), "no reported base": lambda state: state[PULL]["base"].pop("sha"),
            "conflict": put(PULL, "mergeable", value=False), "not computed": put(PULL, "mergeable", value=None),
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
            "tag with the same name": put(POLICY, "branch_policies", 0, "type", value="tag"),
            "ref of unknown kind": lambda state: state[POLICY]["branch_policies"][0].pop("type"),
            "environment id": put(ENV, "id", value=None), "rule id": put(ENV, "protection_rules", 0, "id", value=CANARY),
            "environment time": put(ENV, "updated_at", value=CANARY),
            # Queue and required checks.
            "queue off": replace(RULES, []), "queue partial": put(RULES, 0, "parameters", "grouping_strategy", value="HEADGREEN"),
            **{f"queue id {value}": put(RULES, 0, "ruleset_id", value=value) for value in (None, 0, -61, True, "61")},
            "two queues": lambda state: state[RULES].append(state[RULES][0]),
            "organization queue": put(RULES, 0, "ruleset_source_type", value="Organization"),
            "queue of another repository": put(RULES, 0, "ruleset_source", value="other/repo"),
            "other ruleset": put(RULESET, "id", value=62), "tag ruleset": put(RULESET, "target", value="tag"),
            "ruleset off": put(RULESET, "enforcement", value="disabled"), "ruleset only evaluated": put(RULESET, "enforcement", value="evaluate"),
            "ruleset for main": put(RULESET, "conditions", "ref_name", "include", value=["refs/heads/main"]),
            "develop excluded": put(RULESET, "conditions", "ref_name", "exclude", value=["refs/heads/develop"]),
            "ruleset without the queue": put(RULESET, "rules", value=[]),
            "ruleset with another queue": put(RULESET, "rules", 0, "parameters", value={"grouping_strategy": "HEADGREEN"}),
            "bypass hidden": lambda state: state[RULESET].pop("bypass_actors"),
            "bypass listed": put(RULESET, "bypass_actors", value=[{"actor_id": 1}]),
            "token may bypass": put(RULESET, "current_user_can_bypass", value="always"),
            "unprotected": put(BRANCH, "protected", value=False),
            "admins exempt": put(BRANCH, "protection", "required_status_checks", "enforcement_level", value="non_admins"),
            "check missing": lambda state: state[BRANCH]["protection"]["required_status_checks"]["checks"].pop(0),
            "check unpinned": put(BRANCH, "protection", "required_status_checks", "checks", 0, "app_id", value=None),
            # People.
            "other applicant": put(RUN, "triggering_actor", value=user(DECIDER)), "author decides": put(PULL, "user", value=user(DECIDER)),
            "unknown author": put(PULL, "user", value=None), "text author": put(PULL, "user", "id", value=str(DECIDER)),
            "zero author": put(PULL, "user", "id", value=0), "boolean author": put(PULL, "user", "id", value=True),
            "bot author": put(PULL, "user", "type", value="Bot"), "bot run": put(RUN, "actor", "type", value="Bot"),
            "bot commit": put(COMMITS, 0, "author", "type", value="Bot"), "author of unknown kind": lambda state: state[PULL]["user"].pop("type"),
            "commit author decides": put(COMMITS, 0, "author", value=user(DECIDER)),
            "committer decides": put(COMMITS, 0, "committer", value=user(DECIDER)),
            "unlinked commit author": put(COMMITS, 0, "author", value=None), "unlinked committer": put(COMMITS, 0, "committer", value=None),
            "no commits": replace(COMMITS, []), "hidden commits": put(PULL, "commits", value=2),
            "other commits": put(COMMITS, 0, "sha", value=BASE),
            # The right number of entries, but one commit twice and another one hidden.
            "commit listed twice": lambda state: state[COMMITS].append(state[COMMITS][0]),
            # An incomplete record next to the head.
            **{f"commit without a hash {value}": lambda state, value=value: (
                state[PULL].update(commits=2), state[COMMITS].insert(0, {**state[COMMITS][0], "sha": value})) for value in (None, "", 7, "b" * 39)},
            "repeated commit": lambda state: (state[PULL].update(commits=2), state[COMMITS].append(state[COMMITS][0])),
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
        # The queue may also name develop as the default branch.
        put(RULESET, "conditions", "ref_name", "include", value=["~DEFAULT_BRANCH"])(waiting)
        self.assertEqual(self.run_phase("preflight", waiting)[0], 0)

    def test_conditions_are_compared_by_content(self):
        """Each change is valid on its own. It needs a new decision, also if no identifier or time changed."""
        checks = ("protection", "required_status_checks")

        def swapped(state):  # The same two identifiers, but each belongs to the other kind of rule.
            first, second = state[ENV]["protection_rules"]
            first["id"], second["id"] = second["id"], first["id"]

        def other_ruleset(state):
            state[RULES][0]["ruleset_id"] = 62
            state["/rulesets/62"] = {**state.pop(RULESET), "id": 62}

        def earlier(state):  # Another time within the limit would move the end of the decision.
            state[RUN]["created_at"] = (datetime.now(timezone.utc) - timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ")

        state, candidate = self.wait()
        for name, change in {
            "queue size": put(RULES, 0, "parameters", "max_entries_to_merge", value=2),
            "queue time limit": put(RULES, 0, "parameters", "check_response_timeout_minutes", value=30),
            "queue setting added": put(RULES, 0, "parameters", "merge_method", value="SQUASH"),
            "another branch": put(RULESET, "conditions", "ref_name", "include", value=["refs/heads/develop", "refs/heads/main"]),
            "another rule": lambda state: state[RULESET]["rules"].append({"type": "deletion"}),
            "another effective rule": lambda state: state[RULES].append({"type": "deletion", "ruleset_id": 61}),
            "another ruleset": other_ruleset, "ruleset time": put(RULESET, "updated_at", value="2026-12-01T00:00:01.000+09:00"),
            "another check": lambda state: state[BRANCH]["protection"]["required_status_checks"]["checks"].append({"context": "x", "app_id": 1}),
            "up to date branch": put(BRANCH, *checks, "strict", value=True),
            "environment time": put(ENV, "updated_at", value="2026-12-02T00:00:00Z"), "environment id": put(ENV, "id", value=32),
            "rule id": put(ENV, "protection_rules", 0, "id", value=44), "rule ids swapped": swapped,
            "ref policy id": put(POLICY, "branch_policies", 0, "id", value=52),
            "tree": put(COMMIT, "tree", "sha", value=BASE), "creation of the run": earlier,
        }.items():
            with self.subTest(name=name):
                changed = copy.deepcopy(state)
                change(changed)
                self.assertEqual(self.run_phase("preflight", changed)[0], 0)
                changed[APPROVALS] = [approval(env=changed[ENV]["id"])]
                code, _, text = self.run_phase("verify", changed, candidate)
                self.assertEqual(code, 1)
                self.assertIn("判断待ちの間に", text)
        # Another order of the same lists is not a change.
        def extended(state):
            put(RULESET, "conditions", "ref_name", "include", value=["refs/heads/main", "refs/heads/develop"])(state)
            state[RULESET]["rules"].append({"type": "deletion"})
            state[RULES].append({"type": "deletion", "ruleset_id": 61})

        def backwards(value):
            if isinstance(value, dict):
                return {key: backwards(value[key]) for key in reversed(value)}
            return [backwards(item) for item in reversed(value)] if isinstance(value, list) else value

        extended(state)
        candidate = self.run_phase("preflight", state)[1]["candidate"]
        other = {**state, **{path: backwards(state[path]) for path in (ENV, POLICY, RULES, RULESET, BRANCH)}, APPROVALS: [approval()]}
        self.assertNotEqual(json.dumps(other[RULESET]), json.dumps(state[RULESET]))
        self.assertEqual(self.run_phase("verify", other, candidate)[0], 0)

    def test_people_are_bound_to_the_first_check(self):
        """A party or reviewer that changes while waiting expires the candidate in every direction."""
        def reviewers(*numbers):
            return put(ENV, "protection_rules", 1, "reviewers", value=[{"type": "User", "reviewer": user(number)} for number in numbers])

        second = {"sha": TREE, "author": user(APPLICANT), "committer": user(APPLICANT)}
        setups = {
            # OTHER wrote the only commit and is also a reviewer. Only DECIDER may decide.
            "author": [put(COMMITS, 0, "author", value=user(OTHER)), reviewers(DECIDER, OTHER)],
            "plain": [reviewers(DECIDER, OTHER)], "one": [reviewers(DECIDER)],
            "two commits": [put(PULL, "commits", value=2), lambda state: state[COMMITS].insert(0, copy.deepcopy(second))],
        }
        # Neither an identifier nor the time of the settings changes in any case.
        for setup, change, number in (
            # The link of a commit to OTHER is removed, and OTHER approves.
            ("author", put(COMMITS, 0, "author", value=user(APPLICANT)), OTHER),
            ("author", put(COMMITS, 0, "author", value=user(APPLICANT)), DECIDER),
            # A reviewer turns out to be a party, or a reviewer is replaced, added or removed.
            ("plain", put(COMMITS, 0, "committer", value=user(OTHER)), DECIDER), ("plain", put(PULL, "user", value=user(OTHER)), DECIDER),
            ("one", reviewers(OTHER), OTHER), ("one", reviewers(DECIDER, OTHER), DECIDER), ("plain", reviewers(DECIDER), DECIDER),
            # Same people and number of commits, but other commits or other authors of them.
            ("two commits", put(COMMITS, 0, "sha", value=BASE), DECIDER),
            ("two commits", put(COMMITS, 0, "committer", value=user(OTHER)), DECIDER),
        ):
            with self.subTest(setup=setup, number=number):
                state = configured()
                for apply in setups[setup]:
                    apply(state)
                code, outputs, _ = self.run_phase("preflight", state)
                self.assertEqual(code, 0)
                approved = {**state, APPROVALS: [approval(DECIDER)]}
                self.assertEqual(self.run_phase("verify", approved, outputs["candidate"])[0], 0)
                change(state)
                code, _, text = self.run_phase("verify", {**state, APPROVALS: [approval(number)]}, outputs["candidate"])
                self.assertEqual(code, 1)
                self.assertIn("当事者", text)
        # A party of the first check that stays a party is refused as before.
        state = configured()
        for apply in setups["author"]:
            apply(state)
        candidate = self.run_phase("preflight", state)[1]["candidate"]
        self.assertIn("別の主体による1件だけの承認", self.run_phase("verify", {**state, APPROVALS: [approval(OTHER)]}, candidate)[2])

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
        original = copy.deepcopy(self.event)
        for change in (lambda event: event.update(sender=user(DECIDER)), lambda event: event["pull_request"]["base"].update(sha=TREE),
                       lambda event: event["pull_request"].pop("base"), lambda event: event["pull_request"]["head"].update(sha=TREE)):
            self.event = copy.deepcopy(original)
            change(self.event)
            for phase in ("preflight", "verify"):
                self.assertEqual(self.run_phase(phase, {**state, APPROVALS: [approval()] if phase == "verify" else []}, candidate)[0], 1)
        self.event = original
        for phase in ("", "approve"):
            self.assertEqual(self.run_phase(phase, state)[0], 1)

    def test_isolated_entry_point(self):
        for args in ([], ["preflight"], ["name"], ["verify"], ["verify", CANARY]):
            result = subprocess.run([sys.executable, "-IS", str(SCRIPT), *args], capture_output=True, encoding="utf8", timeout=10,
                                    stdin=subprocess.DEVNULL, env={"GITHUB_EVENT_PATH": "/dev/null", "LC_ALL": "C"})
            self.assertEqual((result.returncode, result.stderr), (1, ""))
            self.assertIn("停止", result.stdout)
            self.assertNotIn(CANARY, result.stdout)


if __name__ == "__main__":
    unittest.main()
