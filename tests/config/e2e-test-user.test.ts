import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Returns the brace-balanced HCL block that starts at `header`.
function block(source: string, header: string): string {
  const start = source.indexOf(header);
  expect(start, `missing ${header}`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unbalanced ${header}`);
}

// Drops HCL comments so commented-out settings cannot satisfy an assertion.
function code(hcl: string): string {
  return hcl
    .split('\n')
    .filter((line) => !/^\s*(#|\/\/)/.test(line))
    .join('\n');
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules') return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

const moduleTf = code(
  readFileSync('terraform/modules/auth/e2e_test_user.tf', 'utf8')
);
const variablesTf = code(
  readFileSync('terraform/modules/auth/variables.tf', 'utf8')
);
const devAuth = code(
  block(
    readFileSync('terraform/environments/dev/main.tf', 'utf8'),
    'module "auth" {'
  )
);
const prdAuth = code(
  block(
    readFileSync('terraform/environments/prd/main.tf', 'utf8'),
    'module "auth" {'
  )
);

const devMain = code(
  readFileSync('terraform/environments/dev/main.tf', 'utf8')
);

describe('DEV E2E Cognito user sign-in is explicit and reviewed', () => {
  test('DEV keeps the user and pins sign-in to one boolean literal', () => {
    expect(devAuth).toMatch(/^\s*create_e2e_test_user\s*=\s*true\s*$/m);
    // A literal, not a root variable: TF_VAR_* or -var must not flip it. Either
    // value is valid (an emergency-disable PR sets false together with the
    // workflow mode, which dev-e2e-disabled.test.ts ties to this literal).
    expect(
      devAuth.match(/^\s*e2e_test_user_enabled\s*=\s*(true|false)\s*$/gm)
    ).toHaveLength(1);
    expect(devAuth.match(/e2e_test_user_enabled/g)).toHaveLength(1);
  });

  test('re-enabling is gated by a reviewed approval recorded before the user update', () => {
    const approval = block(
      devMain,
      'resource "terraform_data" "e2e_admin_sign_in_approval" {'
    );
    // "<UTC issue time> <reason>" literal only: no variable, secret or
    // environment-specific id. The guard parses the same format.
    expect(approval).toMatch(
      /^\s*input\s*=\s*"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z [0-9a-z][0-9a-z-]{2,63}"\s*$/m
    );
    const guard = readFileSync('scripts/rotate_dev_access.py', 'utf8');
    expect(guard).toContain(
      String.raw`APPROVAL_FORMAT = re.compile(r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z) [0-9a-z][0-9a-z-]{2,63}")`
    );
    expect(approval).not.toMatch(/var\.|local\.|data\.|module\./);
    expect(approval).not.toMatch(/\b\d{12}\b|ap-northeast-1_|arn:aws/);
    // The record must not wait for module.auth: the user is ordered after it.
    expect(approval).not.toMatch(
      /depends_on|count|for_each|lifecycle|triggers_replace/
    );
    expect(devAuth).toMatch(
      /^\s*e2e_sign_in_approval\s*=\s*terraform_data\.e2e_admin_sign_in_approval\.output\s*$/m
    );
    expect(devMain.match(/e2e_admin_sign_in_approval/g)).toHaveLength(2);
    // The guard watches exactly this address.
    expect(guard).toContain(
      'E2E_SIGN_IN_APPROVAL = "terraform_data.e2e_admin_sign_in_approval"'
    );
  });

  test('the user update is ordered after the approval only through an inert precondition', () => {
    const user = block(moduleTf, 'resource "aws_cognito_user" "e2e_admin" {');
    expect(user).toMatch(
      /condition\s*=\s*var\.e2e_sign_in_approval == null \|\|/
    );
    // No attribute of the user (and nothing else in the module) reads the approval.
    expect(moduleTf.match(/var\.e2e_sign_in_approval/g)).toHaveLength(2);
    const variables = readFileSync(
      'terraform/modules/auth/variables.tf',
      'utf8'
    );
    expect(block(variables, 'variable "e2e_sign_in_approval" {')).toMatch(
      /default\s*=\s*null/
    );
    // PRD (and any other caller) keeps the null default.
    expect(prdAuth).not.toContain('e2e_sign_in_approval');
  });

  test('no DEV module waits for the whole auth module', () => {
    // A module-wide dependency defers every data source behind it whenever any
    // auth resource (such as the E2E user) changes, turning Lambda, IAM and SQS
    // into unknown updates. Input references already order pool and client.
    const dependsOn = devMain.match(/depends_on\s*=\s*\[[^\]]*\]/g) ?? [];
    expect(dependsOn.length).toBeGreaterThan(0);
    for (const deps of dependsOn) expect(deps).not.toContain('module.auth');
    const lambda = block(devMain, 'module "lambda" {');
    expect(lambda).toMatch(/user_pool_id\s*=\s*module\.auth\.user_pool_id/);
    expect(lambda).toMatch(
      /user_pool_client_id\s*=\s*module\.auth\.user_pool_client_id/
    );
    expect(block(devMain, 'module "api" {')).toMatch(
      /cognito_user_pool_arn\s*=\s*module\.auth\.user_pool_arn/
    );
  });

  test('the module manages enabled explicitly and defaults to disabled', () => {
    const user = block(moduleTf, 'resource "aws_cognito_user" "e2e_admin" {');
    expect(user).toMatch(/^\s*enabled\s*=\s*var\.e2e_test_user_enabled\s*$/m);
    // enabled must never be hidden from the plan, wherever an ignore appears.
    for (const ignore of moduleTf.match(/ignore_changes\s*=\s*\[[^\]]*\]/g) ??
      []) {
      expect(ignore).not.toContain('enabled');
    }
    const variable = block(variablesTf, 'variable "e2e_test_user_enabled" {');
    expect(variable).toMatch(/^\s*type\s*=\s*bool\s*$/m);
    expect(variable).toMatch(/^\s*default\s*=\s*false\s*$/m);
  });

  test('sign-in state never drives creation, deletion or password regeneration', () => {
    for (const header of [
      'resource "random_password" "e2e_admin" {',
      'resource "aws_cognito_user" "e2e_admin" {',
      'resource "aws_cognito_user_in_group" "e2e_admin" {',
      'resource "aws_ssm_parameter" "e2e_admin_email" {',
      'resource "aws_ssm_parameter" "e2e_admin_password" {',
    ]) {
      const resource = block(moduleTf, header);
      expect(resource, header).toMatch(
        /^\s*count\s*=\s*var\.create_e2e_test_user \? 1 : 0\s*$/m
      );
    }
    const password = block(
      moduleTf,
      'resource "random_password" "e2e_admin" {'
    );
    expect(password).not.toContain('e2e_test_user_enabled');
    expect(password).not.toContain('keepers');
    expect(moduleTf.match(/e2e_test_user_enabled/g)).toHaveLength(1);
  });

  test('both credentials come from the generator; SSM changes only on rotation', () => {
    const user = block(moduleTf, 'resource "aws_cognito_user" "e2e_admin" {');
    expect(user).toMatch(
      /^\s*password\s*=\s*random_password\.e2e_admin\[0\]\.result\s*$/m
    );
    expect(user).not.toMatch(/ignore_changes/);
    const ssm = block(
      moduleTf,
      'resource "aws_ssm_parameter" "e2e_admin_password" {'
    );
    expect(ssm).toMatch(
      /^\s*value\s*=\s*random_password\.e2e_admin\[0\]\.result\s*$/m
    );
    // Terraform never rewrites or recreates the existing parameter: no
    // replacement trigger (it deleted the parameter and its history on rotation).
    // Rotation overwrites it in place via rotate_dev_access.py sync-e2e.
    expect(ssm).toMatch(/^\s*ignore_changes\s*=\s*\[value\]\s*$/m);
    expect(ssm).not.toContain('replace_triggered_by');
    expect(ssm).not.toContain('create_before_destroy');
    const tests = readFileSync(
      'terraform/modules/auth/tests/auth.tftest.hcl',
      'utf8'
    );
    for (const run of [
      'e2e_generation_created',
      'e2e_generation_diverged',
      'e2e_normal_apply_keeps_external_generation',
      'e2e_explicit_rotation_keeps_ssm_for_sync',
    ]) {
      expect(tests).toContain(`run "${run}" {`);
    }
  });

  test('PRD does not create the E2E user', () => {
    expect(prdAuth).not.toContain('create_e2e_test_user');
    expect(prdAuth).not.toContain('e2e_test_user_enabled');
  });

  test('no workflow or script re-enables the user outside Terraform', () => {
    const sources = [...files('.github/workflows'), ...files('scripts')].filter(
      (path) => /\.(ya?ml|sh|py|ts|js|mjs)$/.test(path)
    );
    expect(sources.length).toBeGreaterThan(0);
    for (const path of sources) {
      const text = readFileSync(path, 'utf8');
      expect(text, path).not.toMatch(
        /admin-enable-user|AdminEnableUser|admin_enable_user/
      );
      expect(text, path).not.toMatch(
        /TF_VAR_e2e_test_user_enabled|-var[= ]['"]?e2e_test_user_enabled/
      );
    }
  });
});
