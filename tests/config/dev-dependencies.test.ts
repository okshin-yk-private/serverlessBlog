import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (file: string) => readFileSync('terraform/' + file, 'utf8');
const dev = read('environments/dev/main.tf');

function block(source: string, declaration: string) {
  return source.split(declaration + ' {')[1].split('\n}')[0];
}

test('only the DEV distribution consumes the API readiness output', () => {
  const api = read('modules/api/main.tf');
  const ready = block(
    read('modules/api/outputs.tf'),
    'output "origin_stage_name"'
  );
  expect(ready).toContain('aws_api_gateway_stage.main.stage_name');
  expect(ready).toContain('aws_api_gateway_usage_plan_key.cloudfront');
  expect(ready).toContain(
    'aws_iam_role_policy_attachment.api_gateway_cloudwatch'
  );
  // New routes must also be callable before the distribution exposes them.
  for (const type of [
    'aws_lambda_permission',
    'aws_api_gateway_method_settings',
    'aws_api_gateway_gateway_response',
    'aws_api_gateway_integration_response',
  ]) {
    const names = Array.from(
      api.matchAll(new RegExp(`resource "${type}" "(\\w+)"`, 'g')),
      (m) => m[1]
    );
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(ready).toContain(`${type}.${name},`);
  }
  const cdn = block(dev, 'module "cdn"');
  expect(cdn).toMatch(/api_stage_name\s*=\s*module\.api\.origin_stage_name/);
  expect(cdn).toMatch(
    /api_origin_key\s*=\s*module\.api\.cloudfront_origin_key/
  );
  expect(cdn).toMatch(/depends_on\s*=\s*\[module\.storage\]/);
  expect(read('modules/cdn/main.tf')).toContain(
    'origin_path = "/${var.api_stage_name}"'
  );
  expect(read('environments/prd/main.tf')).not.toContain(
    'module.api.origin_stage_name'
  );
});

test('DEV data reads stay independent of code changes while consumers keep their inputs', () => {
  const build = block(dev, 'module "codebuild"');
  expect(build).toMatch(/depends_on\s*=\s*\[module\.storage\]/);
  expect(build).toMatch(/api_url\s*=\s*module\.cdn\.api_base_url/);
  expect(build).toMatch(/release_kvs_arn\s*=\s*module\.cdn\.release_kvs_arn/);
  expect(
    block(read('modules/cdn/outputs.tf'), 'output "api_base_url"')
  ).toContain('aws_cloudfront_distribution.main.domain_name');
  const monitoring = block(dev, 'module "monitoring"');
  expect(monitoring).toMatch(/depends_on\s*=\s*\[module\.database\]/);
  expect(monitoring).toMatch(/api_gateway_stage\s*=\s*module\.api\.stage_name/);
  expect(monitoring).toMatch(
    /lambda_function_names\s*=\s*module\.lambda\.function_names/
  );
});
