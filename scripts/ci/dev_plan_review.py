"""Check the protected human decision for one DEV maintenance candidate.

Usage: python3 -IS scripts/ci/dev_plan_review.py preflight|verify

Read-only. An approval never allows an apply: it lets this exact pull request
candidate enter the merge queue, where a new plan must be routine again.
Anything missing, unreadable or changed stops. Settings are never created here,
and no person, comment or API text is printed. Only a complete preflight gives
the workflow the name of the Environment to wait for.
"""

from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path
import re
import sys

ENVIRONMENT = "dev-maintenance-decision"
# GitHub evaluates a pull_request deployment against this ref, not the branch.
REFS = "refs/pull/*/merge"
WORKFLOW = ".github/workflows/ci-secure.yml"
ACTIONS_APP = 15368
LIFETIME = timedelta(hours=24)
MEANING = "通常許可ではなく、統合候補の新しい計画で再判定が必要"


class Stop(Exception):
    """A fixed, public explanation."""


def require(condition, reason):
    if not condition:
        raise Stop(reason)


def load_core():
    # -I hides this directory from the import path (same as enqueue_pr.py).
    spec = importlib.util.spec_from_file_location(
        "dependabot_automerge", Path(__file__).with_name("dependabot_automerge.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


core = load_core()


def person(value):
    require(type(value) is int and value > 0, "申請または承認の主体を確認できない")
    return value


def candidate(api, env, event, now):
    """Return the public identity of the candidate and the people who asked for it."""
    repository, ref, run_id = env["GITHUB_REPOSITORY"], env["GITHUB_REF"], env["GITHUB_RUN_ID"]
    opened = event["pull_request"]
    number, head = opened["number"], opened["head"]["sha"]
    require(env["GITHUB_EVENT_NAME"] == "pull_request" and ref == f"refs/pull/{number}/merge"
            and env["GITHUB_WORKFLOW_REF"] == f"{repository}/{WORKFLOW}@{ref}",
            "対象外の実行。develop 宛の同一リポジトリ PR だけを扱う")
    run = api(f"/actions/runs/{run_id}")
    # The approval history has no attempt number, so a re-run cannot be told apart.
    require(env["GITHUB_RUN_ATTEMPT"] == "1" and run["run_attempt"] == 1, "再実行では判断できない。新しい実行が必要")
    require(run["id"] == int(run_id) and run["event"] == "pull_request" and run["head_sha"] == head
            and run["path"].split("@")[0] == WORKFLOW, "実行と候補が一致しない")
    created = datetime.fromisoformat(run["created_at"].replace("Z", "+00:00"))
    require(timedelta(0) <= now - created <= LIFETIME, "判断の期限 (実行開始から24時間) が切れた")

    pull = api(f"/pulls/{number}")
    require(pull["state"] == "open" and pull["base"]["ref"] == "develop" and pull["head"]["sha"] == head
            and all(pull[side]["repo"]["full_name"] == repository for side in ("base", "head")),
            "PR の状態、宛先または head が変わった")
    commits = api.pages(f"/pulls/{number}/commits")
    require(len(commits) == pull["commits"] and head in [commit["sha"] for commit in commits],
            "PR の全コミットを確認できない")
    base = api("/git/ref/heads/develop")["object"]["sha"]
    merge = api(f"/git/commits/{env['GITHUB_SHA']}")
    require([parent["sha"] for parent in merge["parents"]] == [base, head], "develop が進んだ、または統合結果が候補と違う")
    target = {"pr": number, "run": int(run_id), "head": head, "base": base,
              "merge": env["GITHUB_SHA"], "tree": merge["tree"]["sha"]}
    require(all(re.fullmatch("[0-9a-f]{40}", target[key]) for key in ("head", "base", "merge", "tree")),
            "候補を識別できない")
    # Whoever wrote part of the change may not decide it, even if another account
    # pushed last. GitHub links commits by e-mail: an unlinked one stops, but a
    # false name in a commit cannot be detected.
    applicants = {person(value) for value in (
        pull["user"]["id"], event["sender"]["id"], int(env["GITHUB_ACTOR_ID"]),
        run["actor"]["id"], run["triggering_actor"]["id"],
        *((commit[side] or {}).get("id") for commit in commits for side in ("author", "committer")))}
    return target, applicants


def queue(api):
    """Require the merge queue and required checks that force the new plan."""
    rules = [rule for rule in api.pages("/rules/branches/develop") if rule["type"] == "merge_queue"]
    require(len(rules) == 1 and rules[0]["parameters"]["grouping_strategy"] == "ALLGREEN"
            and type(rules[0]["ruleset_id"]) is int, "develop の必須 merge queue を確認できない")
    branch = api("/branches/develop")
    checks = branch["protection"]["required_status_checks"]
    required = {check["context"] for check in checks["checks"] if check["app_id"] == ACTIONS_APP}
    require(branch["protected"] is True and checks["enforcement_level"] == "everyone"
            and set(core.WORKFLOWS.values()) <= required, "develop の必須チェックを確認できない")
    return rules[0]["ruleset_id"]


def environment(api, applicants):
    """Return the identity of the protection and the people who may decide."""
    try:
        env = api(f"/environments/{ENVIRONMENT}")
    except core.Blocked as error:
        require(not str(error).endswith("HTTP 404"), f"設定なし: Environment {ENVIRONMENT} がない")
        raise
    require(env["name"] == ENVIRONMENT, "設定なし: 別の Environment が返された")
    rules = {rule["type"]: rule for rule in env["protection_rules"]}
    require(len(rules) == len(env["protection_rules"]) and rules.keys() == {"required_reviewers", "branch_policy"},
            "設定不足: 必須レビュアーと ref 制限だけを設定する")
    reviewers = rules["required_reviewers"]["reviewers"]
    # A named person can be matched to the approval without reading memberships.
    require(all(item["type"] == item["reviewer"]["type"] == "User" for item in reviewers),
            "設定不足: 必須レビュアーは個人で指定する")
    require(rules["required_reviewers"]["prevent_self_review"] is True, "設定不足: 自己承認の禁止が無効")
    require(env["can_admins_bypass"] is False, "設定不足: 管理者によるバイパスが有効")
    policies = api(f"/environments/{ENVIRONMENT}/deployment-branch-policies")
    require(env["deployment_branch_policy"] == {"protected_branches": False, "custom_branch_policies": True}
            and policies["total_count"] == 1 and [item["name"] for item in policies["branch_policies"]] == [REFS],
            f"設定不足: 対象の ref は {REFS} だけにする")
    deciders = {person(item["reviewer"]["id"]) for item in reviewers} - applicants
    require(deciders, "設定不足: 申請・起動した主体と別の承認者がいない")
    identity = [env["id"], *sorted(rule["id"] for rule in env["protection_rules"])]
    require(all(type(value) is int for value in identity)
            and re.fullmatch(r"[0-9]{4}(-[0-9]{2}){2}T[0-9]{2}(:[0-9]{2}){2}Z", env["updated_at"]),
            "Environment を識別できない")
    return {"name": env["name"], "environment": identity, "settings": env["updated_at"]}, deciders


def proposal(api, env, event, now):
    target, applicants = candidate(api, env, event, now)
    settings, deciders = environment(api, applicants)
    return {**target, **settings, "queue": queue(api)}, deciders


def preflight(api, env, event, now):
    target, _ = proposal(api, env, event, now)
    require(api(f"/actions/runs/{target['run']}/approvals") == [], "この実行には既に承認または却下の記録がある")
    return target


def verify(api, env, event, now):
    target, deciders = proposal(api, env, event, now)
    require(env["DEV_DECISION_ENVIRONMENT"] == target["name"], "待機したジョブの Environment 名が確認した名前と違う")
    require(target == json.loads(env["DEV_DECISION_CANDIDATE"]), "判断待ちの間に候補、基点または保護設定が変わった")
    reviews = api(f"/actions/runs/{target['run']}/approvals")
    require(len(reviews) == 1 and reviews[0]["state"] == "approved"
            and [(item["id"], item["name"]) for item in reviews[0]["environments"]]
            == [(target["environment"][0], target["name"])]
            and reviews[0]["user"]["type"] == "User" and reviews[0]["user"]["id"] in deciders,
            "この実行に対する、別の主体による1件だけの承認を確認できない")
    return target


def main(phase):
    env = os.environ
    summary = ["### DEV 個別保守の判断", ""]
    try:
        event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text(encoding="utf8"))
        api = core.GitHub(env["GITHUB_REPOSITORY"], env["GH_TOKEN"])
        target = {"preflight": preflight, "verify": verify}[phase](api, env, event, datetime.now(timezone.utc))
        outputs = (f"candidate={json.dumps(target, separators=(',', ':'))}\nenvironment={target['name']}\n"
                   if phase == "preflight" else "verified=true\n")
        state = "判断待ち" if phase == "preflight" else "判断済み"
        summary += [f"{state}。{MEANING}。", "", f"- PR: {target['pr']}"]
        summary += [f"- {label}: `{target[key]}`" for label, key in (
            ("head", "head"), ("基点 (develop)", "base"), ("統合結果", "merge"), ("tree", "tree"))]
        summary += ["- 期限: 実行開始から24時間。候補、基点、保護設定が変われば失効し、再実行では引き継がない。",
                    "- 承認は適用や保守の実施を許可しない。別経路の保守が完了するまで queue の判定は通らない。"]
        code = 0
    except Stop as error:
        summary.append(f"停止: {error}。この経路では統合できない。")
        code = 1
    except Exception:
        # API errors can contain request details. Report only the category.
        summary.append("停止: GitHub の設定または記録を確認できない。この経路では統合できない。")
        code = 1
    text = "\n".join([*summary, ""])
    sys.stdout.buffer.write(text.encode("utf8"))
    if env.get("GITHUB_STEP_SUMMARY"):
        with open(env["GITHUB_STEP_SUMMARY"], "a", encoding="utf8") as handle:
            handle.write(text)
    # Last, because GitHub keeps the outputs of a step that fails after writing them.
    if code == 0:
        with open(env["GITHUB_OUTPUT"], "a", encoding="utf8") as handle:
            handle.write(outputs)
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) == 2 else ""))
