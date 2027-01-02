"""Check the protected human decision for one DEV maintenance candidate.

Usage: python3 -IS scripts/ci/dev_plan_review.py preflight|verify

Read-only. An approval records that a person confirmed, independently of whoever
did it, that the separate maintenance of this exact candidate is complete. It
never allows an apply: the candidate may only enter the merge queue, where a new
plan must be routine again. Anything missing, unreadable or changed stops, also
protection that this token cannot prove. Settings are never created here, and no
person, comment or API text is printed. Only a complete preflight gives the
workflow the name of the Environment to wait for.
"""

from datetime import datetime, timedelta, timezone
import hashlib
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
# The whole public candidate, exactly as the waiting and rechecking jobs get it.
# ci-secure.yml compares the part before "tree" and the end with its own context.
ID, SHA = "[1-9][0-9]*", "[0-9a-f]{40}"
CANDIDATE = re.compile(
    rf'{{"name":"{ENVIRONMENT}","pr":{ID},"run":{ID},"base":"{SHA}","head":"{SHA}","merge":"{SHA}","tree":"{SHA}",'
    rf'"commits":{ID},"environment":\[{ID}(,{ID}){{3}}\],"settings":"[0-9TZ:-]{{20}}",'
    rf'"queue":\[{ID},"[0-9TZ:.+-]{{20,40}}"\],"people":"[0-9a-f]{{64}}","complete":true}}')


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
    # A bot hides whoever controls it, so it cannot be told apart from a decider.
    require(type(value["id"]) is int and value["id"] > 0 and value["type"] == "User",
            "申請または承認の主体を個人として確認できない")
    return value["id"]


def candidate(api, env, event, now):
    """Return the public identity of the candidate, who asked for it and who wrote each commit."""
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
            and run["path"].split("@")[0] == WORKFLOW and run["actor"]["id"] == int(env["GITHUB_ACTOR_ID"]),
            "実行と候補が一致しない")
    created = datetime.fromisoformat(run["created_at"].replace("Z", "+00:00"))
    require(timedelta(0) <= now - created <= LIFETIME, "判断の期限 (実行開始から24時間) が切れた")

    pull = api(f"/pulls/{number}")
    require(pull["state"] == "open" and pull["base"]["ref"] == "develop" and pull["head"]["sha"] == head
            and all(pull[side]["repo"]["full_name"] == repository for side in ("base", "head")),
            "PR の状態、宛先または head が変わった")
    commits = api.pages(f"/pulls/{number}/commits")
    shas = [commit["sha"] for commit in commits]
    require(len(shas) == len(set(shas)) == pull["commits"] and head in shas, "PR の全コミットを確認できない")
    # The event, the pull request, develop and the merge commit must name one
    # candidate now. GitHub can report an older base: that also stops.
    base = api("/git/ref/heads/develop")["object"]["sha"]
    require(opened["base"]["sha"] == pull["base"]["sha"] == base and pull["mergeable"] is True
            and pull["merge_commit_sha"] == env["GITHUB_SHA"], "develop が進んだ、または PR の統合結果がこの実行と違う")
    merge = api(f"/git/commits/{env['GITHUB_SHA']}")
    require(merge["sha"] == env["GITHUB_SHA"] and [parent["sha"] for parent in merge["parents"]] == [base, head],
            "統合結果が候補と違う")
    target = {"name": ENVIRONMENT, "pr": number, "run": int(run_id), "base": base, "head": head,
              "merge": env["GITHUB_SHA"], "tree": merge["tree"]["sha"], "commits": len(shas)}
    # Whoever wrote part of the change may not decide it, even if another account
    # pushed last. GitHub links commits by e-mail: an unlinked one stops, but a
    # false name in a commit cannot be detected.
    asked = [person(value) for value in (pull["user"], event["sender"], run["actor"], run["triggering_actor"])]
    written = [[commit["sha"], person(commit["author"]), person(commit["committer"])] for commit in commits]
    return target, asked, written


def queue(api, repository):
    """Require a merge queue that nobody can bypass, with the checks that force the new plan."""
    branch = api("/branches/develop")
    checks = branch["protection"]["required_status_checks"]
    required = {check["context"] for check in checks["checks"] if check["app_id"] == ACTIONS_APP}
    require(branch["protected"] is True and checks["enforcement_level"] == "everyone"
            and set(core.WORKFLOWS.values()) <= required, "develop の必須チェックを確認できない")
    rules = [rule for rule in api.pages("/rules/branches/develop") if rule["type"] == "merge_queue"]
    require(len(rules) == 1 and rules[0]["parameters"]["grouping_strategy"] == "ALLGREEN"
            and type(rules[0]["ruleset_id"]) is int and rules[0]["ruleset_id"] > 0
            and (rules[0]["ruleset_source_type"], rules[0]["ruleset_source"]) == ("Repository", repository),
            "develop の必須 merge queue を確認できない")
    ruleset = api(f"/rulesets/{rules[0]['ruleset_id']}")
    refs = ruleset["conditions"]["ref_name"]
    require(ruleset["id"] == rules[0]["ruleset_id"] and ruleset["target"] == "branch" and ruleset["enforcement"] == "active"
            and {"refs/heads/develop", "~DEFAULT_BRANCH"} & set(refs["include"]) and refs["exclude"] == []
            and [rule["parameters"] for rule in ruleset["rules"] if rule["type"] == "merge_queue"] == [rules[0]["parameters"]],
            "merge queue の ruleset が有効で develop を対象とすることを確認できない")
    # GitHub omits the list unless the caller may edit the ruleset. A missing list
    # is not an empty one, and the exemption of this token says nothing of others.
    require("bypass_actors" in ruleset, "無効: merge queue を迂回できる主体の有無を、このトークンの権限では証明できない")
    require(ruleset["bypass_actors"] == [] and ruleset["current_user_can_bypass"] == "never",
            "無効: merge queue を迂回できる主体がいる")
    return [ruleset["id"], ruleset["updated_at"]]


def environment(api):
    """Return the identity of the protection and the people it names."""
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
            and policies["total_count"] == 1
            and [(item["name"], item["type"]) for item in policies["branch_policies"]] == [(REFS, "branch")],
            f"設定不足: 対象の ref は branch の {REFS} だけにする")
    identity = [env["id"], *sorted(rule["id"] for rule in env["protection_rules"]), policies["branch_policies"][0]["id"]]
    return {"environment": identity, "settings": env["updated_at"]}, sorted(person(item["reviewer"]) for item in reviewers)


def proposal(api, env, event, now):
    """Return the text that identifies the candidate, and the people who may decide it."""
    target, asked, written = candidate(api, env, event, now)
    entry = queue(api, env["GITHUB_REPOSITORY"])  # First: no setting of the Environment can replace this proof.
    settings, reviewers = environment(api)
    deciders = set(reviewers) - {*asked, *(author for _, *authors in written for author in authors)}
    require(deciders, "設定不足: 申請・起動した主体と別の承認者がいない")
    target.update(settings, queue=entry)
    # Bind who asked, who wrote each commit and who may decide, so that a later
    # change of any of them expires the candidate. IDs are guessable, and GitHub
    # shows these people on the pull request: this avoids a list, it hides nothing.
    target["people"] = hashlib.sha256(json.dumps([target, asked, written, reviewers]).encode("utf8")).hexdigest()
    text = json.dumps({**target, "complete": True}, separators=(",", ":"))
    require(CANDIDATE.fullmatch(text), "候補または保護設定を識別できない")
    return text, deciders


def decisions(api, env):
    return api(f"/actions/runs/{env['GITHUB_RUN_ID']}/approvals")


def preflight(api, env, event, now):
    text, _ = proposal(api, env, event, now)
    require(decisions(api, env) == [], "この実行には既に承認または却下の記録がある")
    return text


def verify(api, env, event, now):
    text, deciders = proposal(api, env, event, now)
    target = json.loads(text)
    require(env["DEV_DECISION_ENVIRONMENT"] == target["name"], "待機したジョブの Environment 名が確認した名前と違う")
    require(env["DEV_DECISION_CANDIDATE"] == text, "判断待ちの間に候補、基点、当事者または保護設定が変わった")
    reviews = decisions(api, env)
    require(len(reviews) == 1 and reviews[0]["state"] == "approved"
            and [(item["id"], item["name"]) for item in reviews[0]["environments"]]
            == [(target["environment"][0], target["name"])] and person(reviews[0]["user"]) in deciders,
            "この実行に対する、別の主体による1件だけの承認を確認できない")
    return text


def main(phase):
    env = os.environ
    summary = ["### DEV 個別保守の判断", ""]
    try:
        event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text(encoding="utf8"))
        api = core.GitHub(env["GITHUB_REPOSITORY"], env["GH_TOKEN"])
        text = {"preflight": preflight, "verify": verify}[phase](api, env, event, datetime.now(timezone.utc))
        target = json.loads(text)
        outputs = (f"candidate={text}\nenvironment={target['name']}\n" if phase == "preflight" else "verified=true\n")
        state = "判断待ち" if phase == "preflight" else "判断済み"
        summary += [f"{state}。{MEANING}。", "", f"- PR: {target['pr']}"]
        summary += [f"- {label}: `{target[key]}`" for label, key in (
            ("head", "head"), ("基点 (develop)", "base"), ("統合結果", "merge"), ("tree", "tree"))]
        summary += ["- 承認の意味: この候補の公開関数2本の保守が別経路で完了したことを、承認者が実施者とは独立に確認した記録。"
                    "未完了、未確認なら却下する。",
                    "- 承認は適用や保守の実施を許可しない。queue の新しい全体計画が「定常」でなければ統合できない。",
                    "- 期限: 実行開始から24時間。待機は自動で終わらず、期限後の承認は再確認で止まる。"
                    "候補、基点、当事者、保護設定が変われば失効し、再実行では引き継がない。"]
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
