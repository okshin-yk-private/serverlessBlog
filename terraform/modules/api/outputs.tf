# API Module Outputs
# Requirements: 5.1

# REST API outputs
output "rest_api_id" {
  value       = aws_api_gateway_rest_api.main.id
  description = "REST API ID"
}

output "rest_api_execution_arn" {
  value       = aws_api_gateway_rest_api.main.execution_arn
  description = "REST API Execution ARN"
}

output "rest_api_root_resource_id" {
  value       = aws_api_gateway_rest_api.main.root_resource_id
  description = "REST API Root Resource ID"
}

# Stage outputs
output "api_endpoint" {
  value       = aws_api_gateway_stage.main.invoke_url
  description = "API endpoint URL"
}

output "stage_name" {
  value       = aws_api_gateway_stage.main.stage_name
  description = "API Gateway stage name"
}

# Authorizer outputs
output "authorizer_id" {
  value       = aws_api_gateway_authorizer.cognito.id
  description = "Cognito Authorizer ID"
}

# Resource outputs
output "admin_resource_id" {
  value       = aws_api_gateway_resource.admin.id
  description = "Admin resource ID"
}

output "posts_resource_id" {
  value       = aws_api_gateway_resource.posts.id
  description = "Posts resource ID"
}

output "admin_posts_resource_id" {
  value       = aws_api_gateway_resource.admin_posts.id
  description = "Admin Posts resource ID"
}

output "admin_posts_id_resource_id" {
  value       = aws_api_gateway_resource.admin_posts_id.id
  description = "Admin Posts {id} resource ID"
}

output "posts_id_resource_id" {
  value       = aws_api_gateway_resource.posts_id.id
  description = "Posts {id} resource ID"
}

output "admin_images_resource_id" {
  value       = aws_api_gateway_resource.admin_images.id
  description = "Admin Images resource ID"
}

output "admin_images_upload_url_resource_id" {
  value       = aws_api_gateway_resource.admin_images_upload_url.id
  description = "Admin Images upload-url resource ID"
}

output "admin_images_key_resource_id" {
  value       = aws_api_gateway_resource.admin_images_key.id
  description = "Admin Images {key+} resource ID"
}

# Request Validator output
output "request_validator_id" {
  value       = aws_api_gateway_request_validator.main.id
  description = "Request Validator ID"
}

# Deployment output
output "deployment_id" {
  value       = aws_api_gateway_deployment.main.id
  description = "Deployment ID"
}

output "cloudfront_origin_key" {
  value     = var.require_origin_key ? aws_api_gateway_api_key.cloudfront[0].value : ""
  sensitive = true
}

# DEV only. Stage creation alone does not guarantee that the origin accepts
# the key or can invoke the functions. Keep this ordering off the CDN's
# independent data sources and leave existing stage_name consumers unchanged.
output "origin_stage_name" {
  value       = aws_api_gateway_stage.main.stage_name
  description = "Stage for a CloudFront origin after API access is configured"
  depends_on = [
    aws_api_gateway_usage_plan_key.cloudfront,
    aws_api_gateway_method_settings.all,
    aws_api_gateway_method_settings.admin_write,
    aws_api_gateway_gateway_response.default_4xx,
    aws_api_gateway_gateway_response.default_5xx,
    aws_iam_role_policy_attachment.api_gateway_cloudwatch,
    aws_api_gateway_integration_response.admin_posts_options,
    aws_api_gateway_integration_response.admin_posts_id_options,
    aws_api_gateway_integration_response.admin_posts_id_build_status_options,
    aws_api_gateway_integration_response.admin_images_upload_url_options,
    aws_api_gateway_integration_response.admin_images_key_options,
    aws_api_gateway_integration_response.posts_options,
    aws_api_gateway_integration_response.posts_id_options,
    aws_api_gateway_integration_response.posts_by_slug_value_options,
    aws_api_gateway_integration_response.categories_options,
    aws_api_gateway_integration_response.admin_categories_options,
    aws_api_gateway_integration_response.admin_categories_id_options,
    aws_api_gateway_integration_response.admin_categories_sort_options,
    aws_lambda_permission.create_post,
    aws_lambda_permission.list_posts,
    aws_lambda_permission.get_post,
    aws_lambda_permission.get_public_post,
    aws_lambda_permission.update_post,
    aws_lambda_permission.delete_post,
    aws_lambda_permission.build_status_post,
    aws_lambda_permission.get_post_by_slug,
    aws_lambda_permission.get_upload_url,
    aws_lambda_permission.delete_image,
    aws_lambda_permission.list_categories,
    aws_lambda_permission.create_category,
    aws_lambda_permission.update_category,
    aws_lambda_permission.update_categories_sort_order,
    aws_lambda_permission.delete_category,
  ]
}
