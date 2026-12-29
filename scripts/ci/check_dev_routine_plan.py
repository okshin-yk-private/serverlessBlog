"""Classify a saved DEV plan without exposing addresses, values or diagnostics.

The caller must pass the JSON from the binary it will actually apply. Other
changes require a separately reviewed maintenance procedure, never -target.
"""

import base64
import hashlib
import json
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
    return counts


def main():
    plan = None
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
