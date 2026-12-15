# Main configuration for dev environment
# Requirements: 1.6 - Module calls with environment-specific variables

# Get current AWS account ID for constructing ARNs
data "aws_caller_identity" "current" {}

locals {
  # Only credential presence is public; credential values remain sensitive.
  dev_basic_auth_enabled = nonsensitive(var.basic_auth_username != "" && var.basic_auth_password != "")
  common_tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
  }
}

# Generate a distinct bearer token. A Basic credential change invalidates existing sessions.
resource "random_password" "dev_access_session" {
  count   = local.dev_basic_auth_enabled ? 1 : 0
  length  = 48
  special = false

  keepers = {
    basic_auth_revision = sha256(jsonencode([var.basic_auth_username, var.basic_auth_password]))
  }
}

#------------------------------------------------------------------------------
# Module 1: Database (DynamoDB)
# Dependencies: None
#------------------------------------------------------------------------------

module "database" {
  source = "../../modules/database"

  # Note: CDK created table without -dev suffix
  table_name            = "${var.project_name}-posts"
  categories_table_name = "${var.project_name}-categories"
  environment           = var.environment
  enable_pitr           = true

  tags = local.common_tags
}

#------------------------------------------------------------------------------
# Module 2: Auth (Cognito)
# Dependencies: None
#------------------------------------------------------------------------------

module "auth" {
  source = "../../modules/auth"

  # Note: CDK created user pool as "serverless-blog-user-pool"
  user_pool_name           = "${var.project_name}-user-pool"
  environment              = var.environment
  mfa_configuration        = "OPTIONAL"
  enable_passkeys          = var.enable_passkeys
  passkey_relying_party_id = var.domain_name
  password_minimum_length  = 12

  # post-deploy の admin E2E がログインに使うテストユーザー (Issue #520)。
  # 認証情報は SSM SecureString 経由で CI に渡る。
  create_e2e_test_user = true
  # サインインを有効にし、post-deploy の Admin E2E を毎回実行する。
  # deploy.yml の DEV_E2E_ADMIN_SIGN_IN と一致させる (plan ガードが不一致を拒否)。
  # 無効から有効への遷移は、下の承認値を同じ PR で新しい値にしたときだけ許可される。
  e2e_test_user_enabled = true
  # 承認の記録をユーザー更新より先に行わせる順序制御 (値は前提条件の検査にだけ使う)
  e2e_sign_in_approval = terraform_data.e2e_admin_sign_in_approval.output

  tags = local.common_tags
}

# E2E テストユーザーを無効から有効へ戻す、レビュー済みの一回限りの承認
# (scripts/rotate_dev_access.py guard-plan)。形式は "<発行時刻 UTC> <理由>"。
# disabled -> enabled は、同じ normal plan がこの値を前回より新しい発行時刻で記録し、
# かつ refresh 後のユーザー最終更新時刻が発行時刻以前 (承認後にユーザーが一度も
# 変更されていない) のときだけ適用できる。承認はユーザー更新より先に記録される
# (module.auth の e2e_sign_in_approval)。有効化の途中失敗・記録の欠損・緊急無効化・
# 過去の値への巻き戻しのいずれの後も、同じ値では再有効化できず Deploy はガードで
# 停止する。再び有効化するときは、理由をレビューしたうえで現在時刻の新しい値に
# 変える。秘密値や環境固有の ID は書かない。記録の削除はガードが拒否する。
resource "terraform_data" "e2e_admin_sign_in_approval" {
  input = "2026-12-13T07:45:00Z reenable-after-password-update"
}

#------------------------------------------------------------------------------
# Module 3: Storage (S3)
# Dependencies: None (bucket policies added separately after CDN creation)
#------------------------------------------------------------------------------

module "storage" {
  source = "../../modules/storage"

  project_name                = var.project_name
  environment                 = var.environment
  enable_access_logs          = false # Access logs not enabled for dev
  cloudfront_distribution_arn = ""    # Bucket policy set separately to avoid circular dependency
  cors_allow_origins          = ["*"] # Dev-only convenience; not a security boundary.
  # This CORS policy lets the admin browser PUT directly to S3 with a presigned URL;
  # it is not behind CloudFront's Basic Auth (that Function only runs on the site's
  # viewer behaviors, never on the S3 bucket). Object writes still require a valid
  # presigned URL, which the admin API only issues to a Cognito-authenticated caller.
  # See #682.

  tags = local.common_tags
}

#------------------------------------------------------------------------------
# Module 4: Lambda Functions
# Dependencies: database, storage, auth
# Note: cloudfront_domain uses var.domain_name (static) to avoid a real cycle
#       lambda -> cdn -> api -> lambda that would form if we used module.cdn output.
#------------------------------------------------------------------------------

module "lambda" {
  source = "../../modules/lambda"

  environment         = var.environment
  cors_allowed_origin = "*" # Dev-only convenience; not a security boundary.
  # This is the Access-Control-Allow-Origin header the Lambda handlers return.
  # Basic Auth is a CloudFront Function on the site (viewer) behaviors only; it does
  # not run in front of the API. The REGIONAL execute-api endpoint - and CloudFront's
  # /api/* behavior - can be called directly without it. Admin write routes still
  # require a valid Cognito token; see modules/api's per-method throttling (#682)
  # for abuse mitigation on those routes.
  table_name          = module.database.table_name
  table_arn           = module.database.table_arn
  bucket_name         = module.storage.image_bucket_name
  bucket_arn          = module.storage.image_bucket_arn
  user_pool_id        = module.auth.user_pool_id
  user_pool_arn       = module.auth.user_pool_arn
  user_pool_client_id = module.auth.user_pool_client_id
  # Custom domain serves /images/* via CloudFront. When the custom domain is
  # disabled, the Lambda falls back to direct S3 URLs (handled inside the
  # lambda module by treating an empty value as "no CloudFront domain").
  cloudfront_domain = var.enable_custom_domain ? var.domain_name : ""
  enable_xray       = false # X-Ray disabled for dev
  go_binary_path    = "${path.module}/../../../go-functions/bin"

  # Categories domain
  categories_table_name = module.database.categories_table_name
  categories_table_arn  = module.database.categories_table_arn

  # CodeBuild integration for posts/update Lambda
  # Note: CodeBuild project name follows predictable pattern so we can set it before CodeBuild module exists
  # The actual CodeBuild project is created after CDN to get the distribution ID
  # Requirement 10.1: Trigger CodeBuild when post is published
  codebuild_project_name = "${var.project_name}-astro-build-${var.environment}"
  codebuild_project_arn  = "arn:aws:codebuild:${var.aws_region}:${data.aws_caller_identity.current.account_id}:project/${var.project_name}-astro-build-${var.environment}"

  tags = local.common_tags

  # auth は依存先に含めない。user_pool_id / user_pool_arn / user_pool_client_id の
  # 参照が User Pool と App Client への正確な依存 (作成・破棄順序) を既に作る。
  # モジュール単位で auth に依存すると、E2E ユーザーの有効化などユーザー更新だけで
  # このモジュールと下流 (api・cdn・monitoring・codebuild) の data source が apply 時
  # 読取りに延期され、Lambda・IAM・SQS が unknown 値で更新予定になる。
  depends_on = [module.database, module.storage]
}

#------------------------------------------------------------------------------
# Module 5: API Gateway
# Dependencies: auth (for Cognito Authorizer), lambda (for function ARNs)
#------------------------------------------------------------------------------

module "api" {
  source = "../../modules/api"

  require_origin_key    = local.dev_basic_auth_enabled
  api_name              = "${var.project_name}-api-${var.environment}"
  environment           = var.environment
  stage_name            = var.environment
  cognito_user_pool_arn = module.auth.user_pool_arn
  cors_allow_origins    = ["*"]

  # Lambda function ARNs (from Lambda module outputs)
  lambda_create_post_arn              = module.lambda.function_arns["create_post"]
  lambda_create_post_invoke_arn       = module.lambda.function_invoke_arns["create_post"]
  lambda_list_posts_arn               = module.lambda.function_arns["list_posts"]
  lambda_list_posts_invoke_arn        = module.lambda.function_invoke_arns["list_posts"]
  lambda_get_post_arn                 = module.lambda.function_arns["get_post"]
  lambda_get_post_invoke_arn          = module.lambda.function_invoke_arns["get_post"]
  lambda_get_public_post_arn          = module.lambda.function_arns["get_public_post"]
  lambda_get_public_post_invoke_arn   = module.lambda.function_invoke_arns["get_public_post"]
  lambda_update_post_arn              = module.lambda.function_arns["update_post"]
  lambda_update_post_invoke_arn       = module.lambda.function_invoke_arns["update_post"]
  lambda_delete_post_arn              = module.lambda.function_arns["delete_post"]
  lambda_delete_post_invoke_arn       = module.lambda.function_invoke_arns["delete_post"]
  lambda_build_status_post_arn        = module.lambda.function_arns["build_status_post"]
  lambda_build_status_post_invoke_arn = module.lambda.function_invoke_arns["build_status_post"]
  lambda_get_post_by_slug_arn         = module.lambda.function_arns["get_post_by_slug"]
  lambda_get_post_by_slug_invoke_arn  = module.lambda.function_invoke_arns["get_post_by_slug"]
  lambda_get_upload_url_arn           = module.lambda.function_arns["get_upload_url"]
  lambda_get_upload_url_invoke_arn    = module.lambda.function_invoke_arns["get_upload_url"]
  lambda_delete_image_arn             = module.lambda.function_arns["delete_image"]
  lambda_delete_image_invoke_arn      = module.lambda.function_invoke_arns["delete_image"]

  # Categories Lambda function ARNs
  lambda_list_categories_arn                     = module.lambda.function_arns["list_categories"]
  lambda_list_categories_invoke_arn              = module.lambda.function_invoke_arns["list_categories"]
  lambda_create_category_arn                     = module.lambda.function_arns["create_category"]
  lambda_create_category_invoke_arn              = module.lambda.function_invoke_arns["create_category"]
  lambda_update_category_arn                     = module.lambda.function_arns["update_category"]
  lambda_update_category_invoke_arn              = module.lambda.function_invoke_arns["update_category"]
  lambda_update_categories_sort_order_arn        = module.lambda.function_arns["update_categories_sort_order"]
  lambda_update_categories_sort_order_invoke_arn = module.lambda.function_invoke_arns["update_categories_sort_order"]
  lambda_delete_category_arn                     = module.lambda.function_arns["delete_category"]
  lambda_delete_category_invoke_arn              = module.lambda.function_invoke_arns["delete_category"]

  tags = local.common_tags

  # auth は依存先に含めない。cognito_user_pool_arn の参照が User Pool への正確な
  # 依存を作る (理由は module "lambda" の depends_on を参照)。
  depends_on = [module.lambda]
}

#------------------------------------------------------------------------------
# Module 6: CDN (CloudFront)
# Dependencies: storage (for S3 buckets), api (for API Gateway origin)
#------------------------------------------------------------------------------

module "cdn" {
  source = "../../modules/cdn"

  enforce_strict_csp_public = var.enforce_strict_csp_public
  enforce_strict_csp_admin  = var.enforce_strict_csp_admin

  environment                             = var.environment
  image_bucket_name                       = module.storage.image_bucket_name
  image_bucket_regional_domain_name       = module.storage.image_bucket_regional_domain_name
  public_site_bucket_name                 = module.storage.public_site_bucket_name
  public_site_bucket_regional_domain_name = module.storage.public_site_bucket_regional_domain_name
  admin_site_bucket_name                  = module.storage.admin_site_bucket_name
  admin_site_bucket_regional_domain_name  = module.storage.admin_site_bucket_regional_domain_name
  rest_api_id                             = module.api.rest_api_id
  api_stage_name                          = module.api.origin_stage_name
  aws_region                              = var.aws_region
  price_class                             = "PriceClass_100"

  # Basic Auth for dev environment protection (matches CDK configuration)
  api_origin_key           = module.api.cloudfront_origin_key
  enable_basic_auth        = local.dev_basic_auth_enabled
  basic_auth_username      = var.basic_auth_username
  basic_auth_password      = var.basic_auth_password
  basic_auth_session_token = local.dev_basic_auth_enabled ? random_password.dev_access_session[0].result : ""

  # Custom domain configuration
  # Note: acm_certificate_arn should only be set after ACM validation is complete
  use_custom_domain   = var.enable_custom_domain
  domain_names        = var.enable_custom_domain ? [var.domain_name] : []
  acm_certificate_arn = var.enable_custom_domain ? module.acm[0].validated_certificate_arn : ""

  tags = local.common_tags

  # Only the distribution needs a ready API (including invoke permissions
  # and origin key binding). A module-wide edge defers the unrelated edge
  # archive and caller identity on every upstream function code change.
  depends_on = [module.storage]
}

#------------------------------------------------------------------------------
# S3 Bucket Policies for CloudFront OAC
# Created after CDN module to avoid circular dependency
#------------------------------------------------------------------------------

resource "aws_s3_bucket_policy" "images_cloudfront" {
  bucket = module.storage.image_bucket_id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowCloudFrontOAC"
        Effect = "Allow"
        Principal = {
          Service = "cloudfront.amazonaws.com"
        }
        Action   = "s3:GetObject"
        Resource = "${module.storage.image_bucket_arn}/*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = module.cdn.distribution_arn
          }
        }
      },
      {
        # AWS FSBP S3.5: deny any request that does not use TLS.
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          module.storage.image_bucket_arn,
          "${module.storage.image_bucket_arn}/*"
        ]
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      }
    ]
  })

  depends_on = [module.cdn]
}

resource "aws_s3_bucket_policy" "public_site_cloudfront" {
  bucket = module.storage.public_site_bucket_id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowCloudFrontOAC"
        Effect = "Allow"
        Principal = {
          Service = "cloudfront.amazonaws.com"
        }
        Action   = "s3:GetObject"
        Resource = "${module.storage.public_site_bucket_arn}/*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = module.cdn.distribution_arn
          }
        }
      },
      {
        # Distinguish missing public objects (404) from denied requests (403).
        # Public routing always selects an object; query strings are not forwarded.
        Sid       = "AllowCloudFrontMissingObjectStatus"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:ListBucket"
        Resource  = module.storage.public_site_bucket_arn
        Condition = {
          StringEquals = { "AWS:SourceArn" = module.cdn.distribution_arn }
        }
      },
      {
        # AWS FSBP S3.5: deny any request that does not use TLS.
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          module.storage.public_site_bucket_arn,
          "${module.storage.public_site_bucket_arn}/*"
        ]
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      }
    ]
  })

  depends_on = [module.cdn]
}

resource "aws_s3_bucket_policy" "admin_site_cloudfront" {
  bucket = module.storage.admin_site_bucket_id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowCloudFrontOAC"
        Effect = "Allow"
        Principal = {
          Service = "cloudfront.amazonaws.com"
        }
        Action   = "s3:GetObject"
        Resource = "${module.storage.admin_site_bucket_arn}/*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = module.cdn.distribution_arn
          }
        }
      },
      {
        # AWS FSBP S3.5: deny any request that does not use TLS.
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          module.storage.admin_site_bucket_arn,
          "${module.storage.admin_site_bucket_arn}/*"
        ]
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      }
    ]
  })

  depends_on = [module.cdn]
}

#------------------------------------------------------------------------------
# Update Lambda with CloudFront domain
# This updates Lambda environment variables after CDN is created
#------------------------------------------------------------------------------

# Note: Lambda functions will receive the CloudFront domain through a second
# apply or can be configured manually. The domain is used for CORS headers.
# For now, using a null_resource to document this dependency.
# In a production setup, consider using SSM Parameter Store or Secrets Manager.

#------------------------------------------------------------------------------
# Module 7: Monitoring (CloudWatch)
# Dependencies: lambda, database, api
# Note: Alarms disabled for dev environment
#------------------------------------------------------------------------------

module "monitoring" {
  source = "../../modules/monitoring"

  environment           = var.environment
  project_name          = var.project_name
  alarm_email           = var.alarm_email
  lambda_function_names = module.lambda.function_names
  dynamodb_table_names = [
    module.database.table_name,
    module.database.categories_table_name,
  ]
  api_gateway_name  = "${var.project_name}-api-${var.environment}"
  api_gateway_stage = module.api.stage_name
  enable_alarms     = false # Alarms disabled for dev

  tags = local.common_tags

  # Names and stage above order the metric consumers. Keep the database
  # dependency, but do not defer caller identity behind Lambda code changes.
  depends_on = [module.database]
}

#------------------------------------------------------------------------------
# Content Backup (cross-region Markdown export)
# Dependencies: database
# GOVERNANCE mode with a 1-day lock so dev exercises the same Object Lock path
# while staying removable (force_destroy bypasses GOVERNANCE locks).
#------------------------------------------------------------------------------

module "content_backup" {
  source = "../../modules/content-backup"

  project_name          = var.project_name
  environment           = var.environment
  source_region         = var.aws_region
  backup_region         = "ap-northeast-3"
  posts_table_name      = module.database.table_name
  posts_table_arn       = module.database.table_arn
  categories_table_name = module.database.categories_table_name
  categories_table_arn  = module.database.categories_table_arn
  go_binary_path        = "${path.module}/../../../go-functions/bin"
  object_lock_mode      = "GOVERNANCE"
  retention_days        = 1
  force_destroy         = true

  tags = local.common_tags

  # Input references carry precise dependencies; a module-wide dependency
  # defers caller identity and makes the permanent bucket name unknown.
}

#------------------------------------------------------------------------------
# Module 8: CodeBuild (Astro SSG Build)
# Dependencies: storage (for S3 bucket), cdn (for CloudFront distribution)
# Requirements: 8.5, 9.5, 9.6 (Astro SSG Migration spec)
#------------------------------------------------------------------------------

module "codebuild" {
  source = "../../modules/codebuild"

  project_name            = var.project_name
  environment             = var.environment
  public_site_bucket_name = module.storage.public_site_bucket_name
  public_site_bucket_arn  = module.storage.public_site_bucket_arn
  release_kvs_arn         = module.cdn.release_kvs_arn
  aws_region              = var.aws_region
  api_url                 = module.cdn.api_base_url
  verify_basic_auth       = local.dev_basic_auth_enabled
  site_url                = var.enable_custom_domain ? "https://${var.domain_name}" : "https://${module.cdn.distribution_domain_name}"

  # GitHub source configuration for Astro SSG builds
  github_repo   = "https://github.com/okshin-yk-private/serverlessBlog.git"
  github_branch = "develop"

  tags = local.common_tags

  # api_base_url orders the project after the distribution, and the KVS
  # ARN orders its policy. The role's account lookup needs neither.
  depends_on = [module.storage]
}

#------------------------------------------------------------------------------
# Custom Domain Configuration (Optional)
# Dependencies: cdn (for CloudFront domain)
# Enable with: enable_custom_domain = true
#------------------------------------------------------------------------------

# ACM Certificate (us-east-1 required for CloudFront)
module "acm" {
  source = "../../modules/acm"
  providers = {
    aws = aws.us_east_1
  }

  count = var.enable_custom_domain ? 1 : 0

  domain_name               = var.domain_name
  subject_alternative_names = [] # Single domain only for dev
  environment               = var.environment
  project_name              = var.project_name

  # Wait for validation after DNS records are created
  wait_for_validation     = true
  validation_record_fqdns = var.enable_custom_domain ? module.dns_route53[0].acm_validation_record_fqdns : []
}

# Route53 Hosted Zone for dev subdomain
# The module owns the hosted zone and the ACM validation records only.
# The A/AAAA records pointing to CloudFront are created separately below,
# because declaring them inside the module would close a dependency cycle
# (CDN -> ACM -> validation records -> zone -> alias -> CDN).
module "dns_route53" {
  source = "../../modules/dns-route53"

  count = var.enable_custom_domain ? 1 : 0

  zone_name    = var.domain_name # dev.boneofmyfallacy.net
  environment  = var.environment
  project_name = var.project_name

  # ACM validation records
  acm_domain_validation_options = var.enable_custom_domain ? module.acm[0].domain_validation_options : []
}

# Cloudflare NS delegation for dev subdomain
module "dns_cloudflare" {
  source = "../../modules/dns-cloudflare"

  count = var.enable_custom_domain ? 1 : 0

  zone_name   = var.parent_domain # boneofmyfallacy.net
  environment = var.environment

  # NS delegation to Route53
  enable_ns_delegation  = true
  subdomain_to_delegate = "dev"
  route53_ns_records    = module.dns_route53[0].name_servers

  # Don't create apex/www records (those are for prod)
  create_apex_record = false
  create_www_record  = false

  # ACM validation handled by Route53 for dev
  acm_domain_validation_options = []

  depends_on = [module.dns_route53]
}

#------------------------------------------------------------------------------
# Route53 A/AAAA Records for CloudFront
# Created separately to avoid circular dependency:
# CDN needs validated certificate → ACM needs Route53 validation records →
# Route53 would need CDN domain (cycle!)
# By separating these records, the cycle is broken.
#------------------------------------------------------------------------------

resource "aws_route53_record" "cloudfront_apex" {
  count = var.enable_custom_domain ? 1 : 0

  zone_id = module.dns_route53[0].zone_id
  name    = var.domain_name
  type    = "A"

  alias {
    name                   = module.cdn.distribution_domain_name
    zone_id                = "Z2FDTNDATAQYW2" # CloudFront hosted zone ID (constant)
    evaluate_target_health = false
  }

  depends_on = [module.cdn]
}

resource "aws_route53_record" "cloudfront_apex_ipv6" {
  count = var.enable_custom_domain ? 1 : 0

  zone_id = module.dns_route53[0].zone_id
  name    = var.domain_name
  type    = "AAAA"

  alias {
    name                   = module.cdn.distribution_domain_name
    zone_id                = "Z2FDTNDATAQYW2" # CloudFront hosted zone ID (constant)
    evaluate_target_health = false
  }

  depends_on = [module.cdn]
}
