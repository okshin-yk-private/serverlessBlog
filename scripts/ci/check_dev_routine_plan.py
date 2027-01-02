"""Classify a saved DEV plan without exposing addresses, values or diagnostics.

The caller must pass the JSON from the binary it will actually apply. Other
changes require a separately reviewed maintenance procedure, never -target.
Only check() allows a plan. --report explains a rejection in fixed words.
"""

import base64
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[2]
PROVIDERS = {
    "aws": "registry.terraform.io/hashicorp/aws",
    "archive": "registry.terraform.io/hashicorp/archive",
    "cloudflare": "registry.terraform.io/cloudflare/cloudflare",
    "random": "registry.terraform.io/hashicorp/random",
    "terraform": "terraform.io/builtin/terraform",
}

# Do not discover additional functions dynamically. The edge function stays out.
# terraform/modules/lambda/{main,iam}.tf: deployed name, binary, execution role suffix.
FUNCTIONS = {
    "create_post": ("blog-create-post-go", "posts-create", "posts-write"),
    "get_post": ("blog-get-post-go", "posts-get", "posts-read"),
    "get_public_post": ("blog-get-public-post-go", "posts-get_public", "posts-read"),
    "list_posts": ("blog-list-posts-go", "posts-list", "posts-read"),
    "update_post": ("blog-update-post-go", "posts-update", "posts-write"),
    "delete_post": ("blog-delete-post-go", "posts-delete", "posts-write"),
    "build_status_post": ("blog-build-status-post-go", "posts-build_status", "posts-build-status"),
    "reconcile_build_post": ("blog-reconcile-build-post-go", "posts-reconcile_build", "posts-build-reconciler"),
    "get_post_by_slug": ("blog-get-post-by-slug-go", "posts-get_by_slug", "posts-read"),
    "get_upload_url": ("blog-upload-url-go", "images-get_upload_url", "images"),
    "delete_image": ("blog-delete-image-go", "images-delete", "images"),
    "list_categories": ("blog-list-categories-go", "categories-list", "categories-read"),
    "create_category": ("blog-create-category-go", "categories-create", "categories-write"),
    "update_category": ("blog-update-category-go", "categories-update", "categories-write"),
    "update_categories_sort_order": ("blog-update-categories-sort-order-go", "categories-bulk_sort", "categories-write"),
    "delete_category": ("blog-delete-category-go", "categories-delete", "categories-write"),
}
# These may become unknown after code changes. They cannot justify an update
# by themselves. A null placeholder for an unknown value is not a new input.
COMPUTED = {
    "code_sha256", "last_modified", "source_code_size", "version",
    "qualified_arn", "qualified_invoke_arn",
}
READS = {
    "data.aws_caller_identity.current",
    "data.aws_ssm_parameter.legacy_cognito_pool_id",
    "module.cdn.data.aws_caller_identity.edge",
    "module.codebuild.data.aws_caller_identity.current",
    "module.content_backup.data.aws_caller_identity.current",
    "module.content_backup.data.aws_iam_policy_document.lambda_assume_role",
    "module.dns_cloudflare[0].data.cloudflare_zones.main",
    "module.lambda.data.aws_caller_identity.sitebuild",
    "module.lambda.data.aws_iam_policy_document.lambda_assume_role",
    "module.lambda.data.aws_iam_policy_document.sitebuild_reconcile_dlq[0]",
    "module.monitoring.data.aws_caller_identity.monitoring",
    "module.storage.data.aws_caller_identity.current",
}
# Refreshed attributes that rejection diagnostics name, with the JSON type both
# sides must have. Any other changed attribute or resource counts as other.
DRIFT = {
    ("aws_acm_certificate", "not_before"): ("drift_acm_validity", str),
    ("aws_acm_certificate", "not_after"): ("drift_acm_validity", str),
    ("aws_acm_certificate", "renewal_eligibility"): ("drift_acm_renewal", str),
    ("aws_acm_certificate", "renewal_summary"): ("drift_acm_renewal", list),
    ("aws_cloudfront_distribution", "etag"): ("drift_cloudfront_etag", str),
}
# Reviewed DEV public functions: name, comment and SHA-256 of the complete code
# before (#990) and after (#989), with only the two credential literals replaced.
# The routine role must not apply them. A new pair needs its own review here.
# A match proves neither the LIVE stage nor permissions.
REVIEWED = {
    "module.cdn.aws_cloudfront_function.public_ssg": (
        "PublicSsgFunction-dev", "SSG routing and KVS release selection for public site",
        "623b2fdb3a50b06c903e67f72700ba20adc219961ea887d67c22aa97123790e4",
        "0dc7972ef0810c2759c7bc8c9b15bec350ab48f2ee73bb3e27fa9e6c17ba8bfc"),
    "module.cdn.aws_cloudfront_function.public_combined[0]": (
        "PublicCombinedFunction-dev", "Basic Auth, SSG routing and KVS release selection (dev)",
        "0448554805172d2f3e4e3853b24b4f37a079cd234214481ccb70baf0d6ab9020",
        "ecf976126a4b2fd3e0aace782ba40109512360ef559abd2b293379d76c445c87"),
}
# Complete aws_cloudfront_function schema of the locked provider (6.75.0).
FUNCTION_FIELDS = {
    "arn", "code", "comment", "etag", "id", "key_value_store_associations", "live_stage_etag",
    "name", "publish", "runtime", "status", "tags", "tags_all",
}
# A published function. UNPUBLISHED, a deployment in progress and any other word stop.
PUBLISHED = {"UNASSOCIATED", "ASSOCIATED", "DEPLOYED"}
# The unchanged DEV resources that both functions read, as defined in
# terraform/modules/cdn/main.tf and terraform/environments/dev/main.tf: the values
# set there, the provider defaults left alone, other strings, and the attributes
# that Terraform must mark as sensitive.
STORE, SESSION = "module.cdn.aws_cloudfront_key_value_store.public_release", "random_password.dev_access_session[0]"
EVIDENCE = {
    STORE: ({"name": "public-release-dev", "comment": "Active public site release for dev"}, {},
            ("arn", "id", "etag", "last_modified_time"), ()),
    SESSION: ({"length": 48, "special": False},
              {**dict.fromkeys(("lower", "upper", "number", "numeric"), True), "override_special": None,
               **dict.fromkeys(("min_lower", "min_upper", "min_numeric", "min_special"), 0)},
              ("result", "bcrypt_hash", "id"), ("result", "bcrypt_hash")),
}
CREDENTIALS = re.compile(
    r'authorization\.value === ("Basic [A-Za-z0-9+/]+={0,2}");\n'
    r"  var session = cookies\['__Host-dev-access'\] && "
    r"cookies\['__Host-dev-access'\]\.value === (\"[A-Za-z0-9]{48}\");\n")

# Decisions and the exit codes of --report. Anything else is a failed check.
ROUTINE, MAINTENANCE, PROHIBITED, INDETERMINATE = "routine", "maintenance", "prohibited", "indeterminate"
EXITS = {ROUTINE: 0, MAINTENANCE: 3, PROHIBITED: 4, INDETERMINATE: 5}
# The report holds only these words, counts and validated commit/run numbers.
VERDICTS = {
    ROUTINE: ("定常", "定常適用の条件を満たす。統合候補と適用直前の計画でも同じ判定を行う。"),
    MAINTENANCE: ("要保守判断", "通常許可ではなく、統合候補の新しい計画で再判定が必要。定常ロールでは適用できない。"
                  "独立した保守の要否、担当、必要権限、旧版への復旧手段を判断し、保守の完了を独立に確認する。"
                  "新しい全体計画が「定常」に戻るまで統合も配備もしない。"),
    PROHIBITED: ("禁止", "人の承認では通せない。変更を分けるか、個別に設計・承認した保守を先に完了し、新しい全体計画で"
                 "「定常」に戻す。"),
    INDETERMINATE: ("判定不能", "人の承認では通せない。ドリフト、未確定値、形状などの原因を解消し、新しい全体計画を取り直す。"),
}
ACTIONS = {
    ("no-op",): "変更なし", ("read",): "読取", ("update",): "更新", ("create",): "作成", ("delete",): "削除",
    ("forget",): "管理対象から除外", ("delete", "create"): "置換", ("create", "delete"): "置換",
    ("create", "forget"): "置換",
}
KINDS = (
    ("aws_lambda_", "Lambda"), ("aws_cloudfront_distribution", "CloudFront 配信"),
    ("aws_cloudfront_key_value_store", "CloudFront KVS"), ("aws_cloudfrontkeyvaluestore_", "CloudFront KVS"),
    ("aws_cloudfront_function", "CloudFront 関数"), ("aws_cloudfront_", "CloudFront 設定"),
    ("aws_iam_", "IAM"), ("aws_cognito_", "Cognito"), ("random_", "乱数 (認証素材を含む)"),
    ("aws_ssm_", "SSM"), ("aws_s3_", "S3"), ("aws_dynamodb_", "DynamoDB"), ("aws_api_gateway_", "API Gateway"),
    ("aws_acm_", "ACM"), ("aws_codebuild_", "CodeBuild"), ("aws_cloudwatch_", "CloudWatch"),
    ("aws_scheduler_", "Scheduler"), ("aws_sqs_", "SQS"), ("aws_sns_", "SNS"), ("cloudflare_", "外部 DNS"),
)
# Reason: decision, kind of change, explanation.
REASONS = {
    "lambda-code": (ROUTINE, "コードのみ", "許可済み Lambda のコード更新"),
    "reviewed-code": (MAINTENANCE, "審査済みコード (#990 → #989) のみ", "定常ロールの対象外。別の保守が必要"),
    "reviewed-set": (PROHIBITED, "審査済みコード (#990 → #989) のみ", "公開関数2本だけの更新ではない。他の変更と分ける"),
    "reviewed-proof": (INDETERMINATE, "審査済みコード (#990 → #989) のみ", "計画が適用可能で、認証と KVS が DEV の実体と一致することを証明できない"),
    "action": (PROHIBITED, "構成", "更新以外の作用は定常の対象外"),
    "tags": (PROHIBITED, "タグのみ", "定常の対象外の更新"),
    "settings": (PROHIBITED, "設定", "定常の対象外の更新"),
    "function-code": (PROHIBITED, "コード", "審査済みの新旧版と一致しない"),
    "function-credential": (PROHIBITED, "認証値", "コード内の認証値が変わる"),
    "function-attribute": (PROHIBITED, "設定", "コード以外の属性が変わる、または想定値と違う"),
    "read": (INDETERMINATE, "適用時の読取", "計画時に値が決まらない"),
    "unknown": (INDETERMINATE, "未確定値", "適用前に差分を確定できない"),
    "identity": (INDETERMINATE, "識別", "移動、取込、重複、または対象の識別が一致しない"),
    "shape": (INDETERMINATE, "不明", "想定外の属性または形状"),
}
PLAN_REASONS = {
    "incomplete": "計画が不完全、またはエラーを含む", "drift": "管理外のドリフトがある",
    "deferred": "延期された変更または Action がある", "outputs": "出力の変更がある",
    "duplicate": "同じ対象が重複している", "unreadable": "計画の形状を読み取れない",
}


def require(ok):
    if not ok:
        raise ValueError("Not a routine DEV plan")


def unique(items):
    result = dict(items)
    require(len(items) == len(result))
    return result


def known(mask):
    # Terraform can emit containers of empty objects even for known blocks.
    if isinstance(mask, dict):
        return all(known(value) for value in mask.values())
    if isinstance(mask, list):
        return all(known(value) for value in mask)
    return mask is False


def same(a, b):
    # Python equality alone conflates boolean and numeric inputs.
    return json.dumps(a, sort_keys=True, allow_nan=False) == json.dumps(b, sort_keys=True, allow_nan=False)


def unchanged(change):
    require(change["actions"] == ["no-op"] and same(change["before"], change["after"]))
    require(known(change.get("after_unknown", {})))


def check_code(resource, account):
    key = resource["name"]
    if key == "export":
        # The backup function runs in Tokyo. Only its destination is in Osaka.
        # terraform/modules/content-backup/main.tf:14-23,171-175,218-254
        module, folder = "module.content_backup", "content-backup"
        name, binary = "serverless-blog-content-backup-dev", "posts-export_backup"
        role = f"{name}-role"
    else:
        module, folder = "module.lambda", "lambda"
        name, binary, suffix = FUNCTIONS[key]
        role = f"blog-lambda-{suffix}-role"
    require(resource["module_address"] == module and "index" not in resource)
    require(resource["address"] == f"{module}.aws_lambda_function.{key}")
    require(resource["type"] == "aws_lambda_function" and resource["provider_name"] == PROVIDERS["aws"])
    change = resource["change"]
    before, after = change["before"], change["after"]
    archive = f"modules/{folder}/.terraform/tmp/{binary}.zip"
    expected = {
        "function_name": name, "id": name,
        "arn": f"arn:aws:lambda:ap-northeast-1:{account}:function:{name}",
        "role": f"arn:aws:iam::{account}:role/{role}",
        "filename": f"../../{archive}",
        "runtime": "provided.al2023", "handler": "bootstrap", "architectures": ["arm64"],
        "package_type": "Zip", "publish": False,
    }
    if key == "export":
        expected.update({
            "memory_size": 128, "timeout": 120,
            "environment": [{"variables": {
                "TABLE_NAME": "serverless-blog-posts",
                "CATEGORIES_TABLE_NAME": "serverless-blog-categories",
                "BACKUP_BUCKET_NAME": f"{name}-{account}",
                "BACKUP_BUCKET_REGION": "ap-northeast-3",
            }}],
        })
        require(before["tags"]["Module"] == "content-backup")
    require(all(same(before[field], value) for field, value in expected.items()))
    require(before.get("region", "ap-northeast-1") == "ap-northeast-1")
    require(before["tags"]["Environment"] == "dev")
    require(not any(before.get(k) for k in ("image_uri", "s3_bucket", "s3_key", "s3_object_version")))
    old_hash = before["source_code_hash"]
    require(len(base64.b64decode(old_hash, validate=True)) == 32)
    require(old_hash != after["source_code_hash"])
    mask = change["after_unknown"]
    require(isinstance(mask, dict))
    unknown = {k for k, value in mask.items() if not known(value)}
    require(unknown <= COMPUTED and all(mask[k] is True and after.get(k) is None for k in unknown))
    for field in (before.keys() | after.keys()) - unknown - {"source_code_hash"}:
        require(same(before[field], after[field]))

    # source_code_hash is the archive_file output, not the provider's
    # code_sha256 readback. Check the actual ZIP referenced by the saved plan.
    path = ROOT / "terraform" / archive
    require(path.resolve() == path and path.is_file())
    with path.open("rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").digest()
    require(after["source_code_hash"] == base64.b64encode(digest).decode("ascii"))


def dev_account():
    source = (ROOT / "scripts/rotate_dev_access.py").read_text(encoding="utf8")
    account, = re.findall(r'^DEV_ACCOUNT = "([0-9]{12})"$', source, re.M)
    return account


def check_resource(plan, resource, account, seen):
    address = resource["address"]
    require(isinstance(address, str) and address and address not in seen)
    seen.add(address)
    require("previous_address" not in resource and "deposed" not in resource)
    require("importing" not in resource and "generated_config" not in resource)
    require(resource["provider_name"] == PROVIDERS[resource["type"].split("_", 1)[0]])
    mode, change = resource["mode"], resource["change"]
    require(mode in ("managed", "data"))
    require("importing" not in change and "generated_config" not in change)
    require(change.get("replace_paths", []) == [])
    if change["actions"] == ["no-op"]:
        require(isinstance(change["before"], dict))
        unchanged(change)
    elif mode == "data":
        require(change["actions"] == ["read"] and address in READS)
        require(address.rsplit("data.", 1)[1].split(".", 1)[0] == resource["type"])
    else:
        require(plan.get("applyable", True) is True)
        require(change["actions"] == ["update"])
        check_code(resource, account)


def check(plan):
    require(plan["format_version"] == "1.2")
    require(plan["complete"] is True and plan["errored"] is False)
    for key in ("deferred_changes", "action_invocations", "resource_drift"):
        require(plan.get(key, []) == [])
    for change in plan.get("output_changes", {}).values():
        unchanged(change)

    resources = plan["resource_changes"]
    require(isinstance(resources, list) and resources)
    account = dev_account()
    seen = set()
    for resource in resources:
        check_resource(plan, resource, account, seen)


def drift_categories(item):
    # A record counts once in each category it touches. A named attribute must
    # be known, not sensitive and of its type on both sides. Unknown values,
    # anything but a managed update and a record without a visible change are
    # unknown. Masks of an equal value that differ only in shape, with no
    # sensitive mark on either side, are not a change.
    change = item["change"]
    before, after = change["before"], change["after"]
    masks = (change.get("after_unknown", {}), change.get("before_sensitive", False),
             change.get("after_sensitive", False))
    require(change["actions"] == ["update"] and item["mode"] == "managed" and "deposed" not in item)
    require(isinstance(before, dict) and isinstance(after, dict) and isinstance(item["type"], str))
    require(all(isinstance(mask, (dict, bool)) for mask in masks))
    names = DRIFT if item["provider_name"] == PROVIDERS["aws"] else {}
    found = set() if known(masks[0]) else {"drift_unknown"}
    for field in before.keys() | after.keys():
        unknown, *sensitive = (mask.get(field, False) if isinstance(mask, dict) else mask for mask in masks)
        values = before.get(field), after.get(field)
        if not known(unknown) or (field in before and field in after and same(*values)
                                  and (same(*sensitive) or all(map(known, sensitive)))):
            continue
        if (item["type"], field) not in names:
            found.add("drift_other")
            continue
        category, kind = names[item["type"], field]
        entries = [entry for value in values if isinstance(value, list) for entry in value]
        shaped = all(isinstance(value, kind) for value in values) and all(isinstance(e, dict) for e in entries)
        found.add(category if shaped and all(map(known, sensitive)) else "drift_unknown")
    require(found)
    return found


def skeleton(code):
    # Pin every byte except the two literals. Never return or print a literal.
    match, = CREDENTIALS.finditer(code)
    text = (code[:match.start(1)] + "<basic>" + code[match.end(1):match.start(2)]
            + "<session>" + code[match.end(2):])
    return hashlib.sha256(text.encode("utf8")).hexdigest(), match.groups()


def identified(resource, address):
    # Every field Terraform writes for a managed resource, and no other.
    *module, kind, label = address.removesuffix("[0]").split(".")
    expected = {"address": address, "mode": "managed", "type": kind, "name": label,
                "provider_name": PROVIDERS[kind.split("_", 1)[0]],
                **({"module_address": ".".join(module)} if module else {}),
                **({"index": 0} if address.endswith("[0]") else {})}
    return same({k: v for k, v in resource.items() if k != "change"}, expected)


def fits(mask, value, marked=False):
    # A mask has the structure of its value and only known keys. No mark, unless expected.
    if marked and mask is True:
        return True
    if isinstance(value, dict):
        return (isinstance(mask, dict) and mask.keys() <= value.keys()
                and all(fits(mask[k], value[k], marked) for k in mask))
    if isinstance(value, list):
        return isinstance(mask, list) and len(mask) == len(value) and all(map(fits, mask, value))
    return mask is False


def texts(value):
    return isinstance(value, dict) and all(isinstance(item, str) for pair in value.items() for item in pair)


def function_reason(resource, account):
    """Return reviewed-code only if the reviewed code pair is the sole change."""
    address = resource["address"]
    name, comment, old, new = REVIEWED[address]
    change = resource["change"]
    if not identified(resource, address):
        return "identity"
    if change["actions"] != ["update"]:
        return "action"
    if change.keys() != {"actions", "before", "after", "after_unknown", "before_sensitive", "after_sensitive"}:
        return "shape"
    before, after = change["before"], change["after"]
    if not known(change["after_unknown"]):
        return "unknown"
    if before.keys() != FUNCTION_FIELDS or after.keys() != FUNCTION_FIELDS:
        return "shape"
    expected = {"name": name, "id": name, "comment": comment, "runtime": "cloudfront-js-2.0", "publish": True,
                "arn": f"arn:aws:cloudfront::{account}:function/{name}"}
    stores = before["key_value_store_associations"]
    store = rf"arn:aws:cloudfront::{account}:key-value-store/[0-9a-f]{{8}}(-[0-9a-f]{{4}}){{3}}-[0-9a-f]{{12}}"
    if (not all(same(before[field], value) for field, value in expected.items())
            or not all(same(before[field], after[field]) for field in FUNCTION_FIELDS - {"code"})
            or not (isinstance(stores, list) and len(stores) == 1 and re.fullmatch(store, stores[0]))
            or not all(isinstance(before[field], str) and before[field] for field in ("etag", "live_stage_etag"))
            or before["status"] not in PUBLISHED
            or not (before["tags"] is None or texts(before["tags"]))
            or not (texts(before["tags_all"]) and before["tags_all"].get("Environment") == "dev")):
        return "function-attribute"
    if not fits(change["after_unknown"], after):
        return "shape"
    for side, value in (("before_sensitive", before), ("after_sensitive", after)):
        mask = change[side]
        if mask["code"] is not True or not fits({k: v for k, v in mask.items() if k != "code"}, value):
            return "shape"
    try:
        (was, old_secrets), (now, new_secrets) = skeleton(before["code"]), skeleton(after["code"])
    except ValueError:
        return "function-code"
    if old_secrets != new_secrets:
        return "function-credential"
    return "reviewed-code" if (was, now) == (old, new) else "function-code"


def evidence(plan, address):
    """Return an unchanged DEV resource whose values, types and masks agree with its definition."""
    item, = (item for item in plan["resource_changes"] if item["address"] == address)
    require(identified(item, address))
    unchanged(item["change"])
    change, value = item["change"], item["change"]["after"]
    fixed, defaults, strings, secret = EVIDENCE[address]
    # An attribute that this does not need may be absent, but not contradict the definition.
    require(all(same(value[field], expected) for field, expected in fixed.items())
            and all(same(value.get(field, expected), expected) for field, expected in defaults.items())
            and all(isinstance(value.get(field, ""), str) for field in strings)
            and (value.get("tags") is None or texts(value["tags"]))
            and all(texts(value.get(field, {})) for field in ("keepers", "tags_all"))
            and value.get("tags_all", {"Environment": "dev"}).get("Environment") == "dev")
    require(fits(change["after_unknown"], value))
    for mask in (change["before_sensitive"], change["after_sensitive"]):
        # The keeper of the session is made from the login, so it may be marked too.
        require(isinstance(mask, dict) and mask.keys() <= value.keys()
                and all(mask.get(field) is True for field in secret if field in value)
                and all(fits(mark, value[field], field in (*secret, "keepers")) for field, mark in mask.items()))
    return value


def candidate_reason(plan):
    """Keep reviewed-code only for the one known pair, bound to the DEV resources it reads.

    Credentials are compared in memory. Neither they nor a hash of them leaves here.
    """
    try:
        pair = [item for item in plan["resource_changes"] if item["change"]["actions"] != ["no-op"]]
        if sorted(item["address"] for item in pair) != sorted(REVIEWED):
            return "reviewed-set"
        require(plan["applyable"] is True)
        store, session = evidence(plan, STORE), evidence(plan, SESSION)
        login = [plan["variables"][f"basic_auth_{field}"]["value"] for field in ("username", "password")]
        require(all(isinstance(value, str) and value for value in login))
        basic = base64.b64encode(":".join(login).encode("utf8")).decode("ascii")
        literals = f'"Basic {basic}"', '"' + session["result"] + '"'
        for item in pair:
            after = item["change"]["after"]  # function_reason() proved that before has the same values.
            require(skeleton(after["code"])[1] == literals and same(after["key_value_store_associations"], [store["arn"]]))
        return "reviewed-code"
    except Exception:
        return "reviewed-proof"


def reason_for(resource, account):
    # Only for a resource that check_resource() rejected. Never allows it.
    if resource.get("address") in REVIEWED:
        return function_reason(resource, account)
    change = resource["change"]
    if (resource["mode"] not in ("managed", "data") or "importing" in change or "generated_config" in change
            or {"previous_address", "deposed", "importing", "generated_config"} & resource.keys()
            or resource["provider_name"] != PROVIDERS[resource["type"].split("_", 1)[0]]):
        return "identity"
    actions = tuple(change["actions"])
    if actions == ("read",):
        return "read"
    if actions not in (("update",), ("no-op",)):
        return "action" if actions in ACTIONS else "shape"
    before, after = change["before"], change["after"]
    unknown = {k for k, mask in change["after_unknown"].items() if not known(mask)}
    if unknown - (COMPUTED if resource["type"] == "aws_lambda_function" else set()):
        return "unknown"
    changed = {k for k in (before.keys() | after.keys()) - unknown
               if k not in before or k not in after or not same(before[k], after[k])}
    if resource["type"] == "aws_lambda_function":
        changed -= {"source_code_hash"}  # An allowed hash with a wrong ZIP is unreadable, not a setting.
    if actions == ("no-op",) or not changed:
        return "shape"
    return "tags" if changed <= {"tags", "tags_all"} else "settings"


def classify(plan):
    """Explain a plan: decision, (target, action, reason) counts and plan reasons."""
    rows, problems = Counter(), set()
    try:
        check(plan)
        allowed = True
    except Exception:
        allowed = False
    try:
        if not (plan["format_version"] == "1.2" and plan["complete"] is True and plan["errored"] is False
                and (allowed or plan.get("applyable", True) is True)):
            problems.add("incomplete")
        if plan.get("resource_drift", []) != []:
            problems.add("drift")
        if plan.get("deferred_changes", []) != [] or plan.get("action_invocations", []) != []:
            problems.add("deferred")
        try:
            for change in plan.get("output_changes", {}).values():
                unchanged(change)
        except Exception:
            problems.add("outputs")
        resources, account, seen = plan["resource_changes"], dev_account(), set()
        addresses = [item["address"] for item in resources]
        if len(set(addresses)) != len(addresses):
            problems.add("duplicate")
        for item in resources:
            try:
                check_resource(plan, item, account, seen)
                if item["change"]["actions"] != ["update"]:
                    continue
                reason = "lambda-code"
            except Exception:
                try:
                    reason = reason_for(item, account)
                except Exception:
                    reason = "shape"
            kind = next((label for prefix, label in KINDS if str(item.get("type")).startswith(prefix)), "その他")
            if reason == "reviewed-code":
                kind = "CloudFront 公開関数 " + REVIEWED[item["address"]][0]
            try:
                action = ACTIONS[tuple(item["change"]["actions"])]
            except Exception:
                action = "不明"
            rows[kind, action, reason] += 1
        # Each row is right on its own. Nothing else may accompany the pair.
        if {REASONS[reason][0] for _, _, reason in rows} - {ROUTINE} == {MAINTENANCE}:
            whole = candidate_reason(plan)
            rows = Counter({(kind, action, whole if reason == "reviewed-code" else reason): count
                            for (kind, action, reason), count in rows.items()})
    except Exception:
        problems.add("unreadable")
    if allowed:
        return ROUTINE, rows, problems
    found = {REASONS[reason][0] for _, _, reason in rows}
    for decision in (INDETERMINATE, PROHIBITED, MAINTENANCE):
        if decision in found or (decision == INDETERMINATE and problems):
            return decision, rows, problems
    return INDETERMINATE, rows, problems | {"unreadable"}


def report(plan, env):
    decision, rows, problems = classify(plan)
    title, needed = VERDICTS[decision]
    order = list(REASONS)
    lines = [f"### DEV 定常適用の判定: {title} (`{decision}`)", "", needed, ""]
    if rows:
        lines += ["| 対象 | 作用 | 変更分類 | 判定 | 理由 | 件数 |", "| --- | --- | --- | --- | --- | ---: |"]
        for (kind, action, reason), count in sorted(rows.items(), key=lambda row: (-order.index(row[0][2]), row[0])):
            verdict, change, why = REASONS[reason]
            lines.append(f"| {kind} | {action} | {change} | {VERDICTS[verdict][0]} | {why} | {count} |")
        lines.append("")
    lines += [f"- 計画全体: {PLAN_REASONS[problem]}" for problem in PLAN_REASONS if problem in problems]
    for label, key, pattern in (
        ("候補の head", "CANDIDATE_HEAD", "[0-9a-f]{40}"), ("イベント時の基点", "CANDIDATE_BASE", "[0-9a-f]{40}"),
        ("計画した統合結果", "GITHUB_SHA", "[0-9a-f]{40}"),
        ("実行", "GITHUB_RUN_ID", "[0-9]{1,20}"), ("試行", "GITHUB_RUN_ATTEMPT", "[0-9]{1,5}"),
    ):
        value = env.get(key, "")
        lines.append(f"- {label}: `{value if re.fullmatch(pattern, value) else '不明'}`")
    lines += ["- 対象名、属性値、コード、診断は表示しない。権限、公開中の版、認証の世代はこの判定では証明されない。", ""]
    return decision, "\n".join(lines)


def rejection_counts(plan):
    # Diagnostic only. A malformed record, output or ZIP must never turn
    # a rejected plan into a successful check. Categories can overlap.
    counts = dict(
        drift=len(plan.get("resource_drift", [])),
        deferred=len(plan.get("deferred_changes", [])),
        invocations=len(plan.get("action_invocations", [])),
        incomplete=int(plan.get("complete") is not True),
        outputs=0, code_updates=0, denied_updates=0, unknown_updates=0,
        policy_unknown=0, configuration_changes=0, denied_reads=0,
        archive_reads=0, identity_reads=0, pending_dependency=0, other_rejected=0,
        drift_acm_validity=0, drift_acm_renewal=0, drift_cloudfront_etag=0, drift_other=0, drift_unknown=0,
        class_maintenance=0, class_prohibited=0, class_indeterminate=0,
    )
    for change in plan.get("output_changes", {}).values():
        try:
            unchanged(change)
        except Exception:
            counts["outputs"] += 1
    # Each drift record counts in at least one drift_* category, independent
    # of resource_changes. Only a list holds records: any other container,
    # even an empty one, is a single unknown record.
    drift = plan.get("resource_drift", [])
    for item in drift if isinstance(drift, list) else [None]:
        try:
            found = drift_categories(item)
        except Exception:
            found = {"drift_unknown"}
        for category in found:
            counts[category] += 1

    account, seen = dev_account(), set()
    for item in plan["resource_changes"]:
        change = item["change"]
        if change["actions"] == ["read"]:
            counts["archive_reads"] += int(item["type"] == "archive_file")
            counts["identity_reads"] += int(item["type"] == "aws_caller_identity")
            counts["pending_dependency"] += int(item.get("action_reason") == "read_because_dependency_pending")
        try:
            check_resource(plan, item, account, seen)
        except Exception:
            if change["actions"] == ["read"]:
                counts["denied_reads"] += 1
            elif change["actions"] == ["update"]:
                counts["denied_updates"] += 1
                mask = change.get("after_unknown", {})
                counts["unknown_updates"] += int(not known(mask))
                counts["policy_unknown"] += int(any(
                    not known(mask.get(field, False)) for field in ("policy", "assume_role_policy")
                ))
                # Only compare known inputs. Do not count Lambda code or
                # provider-computed metadata as configuration changes.
                before, after = change["before"], change["after"]
                ignored = COMPUTED | {"source_code_hash"} if item["type"] == "aws_lambda_function" else set()
                counts["configuration_changes"] += int(any(
                    known(mask.get(field, False)) and
                    (field not in before or field not in after or not same(before[field], after[field]))
                    for field in (before.keys() | after.keys()) - ignored
                ))
            else:
                counts["other_rejected"] += 1
        else:
            counts["code_updates"] += int(change["actions"] == ["update"])
    for (_, _, reason), count in classify(plan)[1].items():
        if REASONS[reason][0] != ROUTINE:
            counts["class_" + REASONS[reason][0]] += count
    return counts


def main():
    plan = None
    if sys.argv[1:] == ["--report"]:
        try:
            plan = json.load(sys.stdin, object_pairs_hook=unique)
        except Exception:
            # The report calls an unreadable plan indeterminate. It shows neither the input nor this error.
            plan = None
        decision, text = report(plan, os.environ)
        sys.stdout.buffer.write(text.encode("utf8"))
        return EXITS[decision]
    try:
        plan = json.load(sys.stdin, object_pairs_hook=unique)
        check(plan)
    except Exception:
        if sys.argv[1:] == ["--diagnostics"]:
            try:
                counts = rejection_counts(plan)
            except Exception:
                counts = {"unclassified": 1}
            print("DEV routine rejected " + json.dumps(counts, sort_keys=True))
        print("DEV plan requires separate review. Routine deployment stopped.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
