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

# Deliberately independent of dynamically discovered functions. In particular
# the content backup exporter and edge function must never enter this set.
# terraform/modules/lambda/main.tf:38-120 (resource name, deployed name, binary)
FUNCTIONS = {
    "create_post": ("blog-create-post-go", "posts-create"),
    "get_post": ("blog-get-post-go", "posts-get"),
    "get_public_post": ("blog-get-public-post-go", "posts-get_public"),
    "list_posts": ("blog-list-posts-go", "posts-list"),
    "update_post": ("blog-update-post-go", "posts-update"),
    "delete_post": ("blog-delete-post-go", "posts-delete"),
    "build_status_post": ("blog-build-status-post-go", "posts-build_status"),
    "reconcile_build_post": ("blog-reconcile-build-post-go", "posts-reconcile_build"),
    "get_post_by_slug": ("blog-get-post-by-slug-go", "posts-get_by_slug"),
    "get_upload_url": ("blog-upload-url-go", "images-get_upload_url"),
    "delete_image": ("blog-delete-image-go", "images-delete"),
    "list_categories": ("blog-list-categories-go", "categories-list"),
    "create_category": ("blog-create-category-go", "categories-create"),
    "update_category": ("blog-update-category-go", "categories-update"),
    "update_categories_sort_order": ("blog-update-categories-sort-order-go", "categories-bulk_sort"),
    "delete_category": ("blog-delete-category-go", "categories-delete"),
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
    name, binary = FUNCTIONS[key]
    require(resource["module_address"] == "module.lambda" and "index" not in resource)
    require(resource["address"] == f"module.lambda.aws_lambda_function.{key}")
    require(resource["type"] == "aws_lambda_function" and resource["provider_name"] == PROVIDERS["aws"])
    change = resource["change"]
    before, after = change["before"], change["after"]
    expected = {
        "function_name": name, "id": name,
        "arn": f"arn:aws:lambda:ap-northeast-1:{account}:function:{name}",
        "filename": f"../../modules/lambda/.terraform/tmp/{binary}.zip",
        "runtime": "provided.al2023", "handler": "bootstrap", "architectures": ["arm64"],
        "package_type": "Zip", "publish": False,
    }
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
    path = ROOT / "terraform/modules/lambda/.terraform/tmp" / f"{binary}.zip"
    require(path.resolve() == path and path.is_file())
    with path.open("rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").digest()
    require(after["source_code_hash"] == base64.b64encode(digest).decode("ascii"))


def check(plan):
    require(plan["format_version"] == "1.2")
    require(plan["complete"] is True and plan["errored"] is False)
    for key in ("deferred_changes", "action_invocations", "resource_drift"):
        require(plan.get(key, []) == [])
    for change in plan.get("output_changes", {}).values():
        unchanged(change)

    resources = plan["resource_changes"]
    require(isinstance(resources, list) and resources)
    source = (ROOT / "scripts/rotate_dev_access.py").read_text(encoding="utf8")
    account, = re.findall(r'^DEV_ACCOUNT = "([0-9]{12})"$', source, re.M)
    seen = set()
    for resource in resources:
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


def main():
    try:
        check(json.load(sys.stdin, object_pairs_hook=unique))
    except Exception:
        print("DEV plan requires separate review. Routine deployment stopped.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
