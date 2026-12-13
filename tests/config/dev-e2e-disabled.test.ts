import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const workflow = readFileSync('.github/workflows/deploy.yml', 'utf8');
const jobStart = workflow.indexOf('\n  post-deploy-e2e-dev:\n');
const nextJob = workflow.slice(jobStart + 1).search(/\n {2}[a-z0-9-]+:\n/);
const e2eJob = workflow.slice(
  jobStart,
  nextJob < 0 ? undefined : jobStart + 1 + nextJob
);

// Returns the `run: |` script of the named step inside the E2E job.
function stepScript(name: string): string {
  const lines = e2eJob.split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  expect(start, `missing step ${name}`).toBeGreaterThanOrEqual(0);
  const indent = lines[start].indexOf('-');
  const run = lines.findIndex(
    (line, i) => i > start && line.trim() === 'run: |'
  );
  const body: string[] = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() && line.search(/\S/) <= indent + 2) break;
    body.push(line);
  }
  const depth = Math.min(
    ...body.filter((l) => l.trim()).map((l) => l.search(/\S/))
  );
  return body.map((line) => line.slice(depth)).join('\n');
}

function stepBlock(name: string): string {
  const start = e2eJob.indexOf(`- name: ${name}`);
  expect(start, `missing step ${name}`).toBeGreaterThanOrEqual(0);
  const next = e2eJob.indexOf('\n      - name:', start + 1);
  // Drop comment lines so the next step's leading comments are not attributed here.
  return e2eJob
    .slice(start, next < 0 ? undefined : next)
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
}

// Runs a step script with a fake aws CLI. Values are fictitious; nothing leaves
// the temporary directory.
function runStep(name: string, env: Record<string, string>, awsScript: string) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-e2e-disabled-'));
  try {
    const aws = join(dir, 'aws');
    writeFileSync(
      aws,
      `#!/bin/bash\necho "$*" >> "${dir}/calls"\n${awsScript}\n`
    );
    chmodSync(aws, 0o700);
    for (const file of ['output', 'summary', 'calls']) {
      writeFileSync(join(dir, file), '');
    }
    const result = spawnSync(
      'bash',
      ['-e', '-o', 'pipefail', '-c', stepScript(name)],
      {
        encoding: 'utf8',
        env: {
          PATH: `${dir}:/usr/bin:/bin`,
          GITHUB_OUTPUT: join(dir, 'output'),
          GITHUB_STEP_SUMMARY: join(dir, 'summary'),
          ...env,
        },
      }
    );
    const read = (file: string) => readFileSync(join(dir, file), 'utf8');
    return {
      status: result.status,
      stdout: result.stdout + result.stderr,
      output: read('output'),
      summary: read('summary'),
      calls: read('calls'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CONFIG = 'Get DEV environment config from SSM';
const VERIFY = 'Verify DEV E2E admin stays disabled';
const fakeSsm = `case "$*" in
  *e2e/admin-password*) echo fixture-secret-value ;;
  *e2e/admin-email*) echo fixture-user@example.invalid ;;
  *) echo fixture-config ;;
esac`;

describe('DEV E2E admin while sign-in is intentionally disabled', () => {
  test('the workflow mode matches the Terraform literal and username', () => {
    const devMain = readFileSync('terraform/environments/dev/main.tf', 'utf8');
    expect(devMain).toMatch(/^\s*e2e_test_user_enabled\s*=\s*false\s*$/m);
    expect(workflow).toMatch(/^ {2}DEV_E2E_ADMIN_SIGN_IN: 'disabled'$/m);
    const variables = readFileSync(
      'terraform/modules/auth/variables.tf',
      'utf8'
    );
    const username = variables.match(
      /variable "e2e_test_user_email" \{[^}]*default\s*=\s*"([^"]+)"/
    )?.[1];
    expect(username).toBeTruthy();
    expect(workflow).toContain(`DEV_E2E_ADMIN_USERNAME: '${username}'`);
  });

  test('disabled mode never reads or emits admin credentials', () => {
    const result = runStep(
      CONFIG,
      { DEV_E2E_ADMIN_SIGN_IN: 'disabled' },
      fakeSsm
    );
    expect(result.status, result.stdout).toBe(0);
    expect(result.calls).not.toContain('/e2e/');
    expect(result.output).toContain('e2e_admin_email=\n');
    expect(result.output).toContain('e2e_admin_password=\n');
    expect(result.output + result.stdout).not.toContain('fixture-secret');
    expect(result.output).toContain('base_url=fixture-config');
  });

  test('enabled mode keeps reading the credentials; unknown modes fail', () => {
    const enabled = runStep(
      CONFIG,
      { DEV_E2E_ADMIN_SIGN_IN: 'enabled' },
      fakeSsm
    );
    expect(enabled.status, enabled.stdout).toBe(0);
    expect(enabled.output).toContain('e2e_admin_password=fixture-secret-value');
    for (const mode of ['', 'Enabled', 'true']) {
      const result = runStep(CONFIG, { DEV_E2E_ADMIN_SIGN_IN: mode }, fakeSsm);
      expect(result.status).not.toBe(0);
      expect(result.output).not.toContain('fixture-secret');
    }
  });

  test('the disabled state is verified and the skipped login is declared', () => {
    const env = { DEV_E2E_ADMIN_USERNAME: 'fixture-user@example.invalid' };
    const ok = runStep(
      VERIFY,
      env,
      `case "$1" in ssm) echo fixture-pool ;; *) echo False ;; esac`
    );
    expect(ok.status, ok.stdout).toBe(0);
    expect(ok.calls).toContain(
      'cognito-idp admin-get-user --user-pool-id fixture-pool --username fixture-user@example.invalid --query Enabled --output text'
    );
    expect(ok.calls).not.toContain('/e2e/');
    expect(ok.summary).toContain('Enabled=false confirmed');
    expect(ok.summary).toContain('Admin login check: **NOT PERFORMED**');
  });

  test('an enabled, missing or unconfirmable user fails the job', () => {
    const env = { DEV_E2E_ADMIN_USERNAME: 'fixture-user@example.invalid' };
    for (const cognito of [
      'echo True',
      'echo None',
      'echo',
      'echo "(UserNotFoundException)" >&2; exit 254',
      'echo "(AccessDeniedException)" >&2; exit 254',
    ]) {
      const result = runStep(
        VERIFY,
        env,
        `case "$1" in ssm) echo fixture-pool ;; *) ${cognito} ;; esac`
      );
      expect(result.status, cognito).not.toBe(0);
      expect(result.summary).not.toContain('NOT PERFORMED');
    }
    const noPool = runStep(VERIFY, env, 'exit 254');
    expect(noPool.status).not.toBe(0);
  });

  test('public checks run first; the disabled check runs even if they fail', () => {
    expect(stepBlock(VERIFY)).toContain(
      "if: always() && !cancelled() && steps.config.outcome == 'success' && env.DEV_E2E_ADMIN_SIGN_IN == 'disabled'"
    );
    expect(stepBlock(VERIFY)).not.toContain('continue-on-error');
    const order = [
      '- name: Run Post-Deploy E2E Tests (Public)',
      '- name: Upload Public E2E Test Report',
      `- name: ${VERIFY}`,
      '- name: Run Post-Deploy E2E Tests (Admin)',
      '- name: Upload Admin E2E Test Report',
      '- name: Verify public contract (no internal fields, strict CSP)',
    ].map((step) => e2eJob.indexOf(step));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(stepBlock('Run Post-Deploy E2E Tests (Public)')).toContain(
      'bun run test:e2e:aws -- --project=chromium --workers=1'
    );
    expect(stepBlock('Run Post-Deploy E2E Tests (Public)')).not.toContain(
      'if:'
    );
    expect(
      stepBlock('Verify public contract (no internal fields, strict CSP)')
    ).toContain("if: always() && steps.config.outcome == 'success'");
  });

  test('admin login, API check and artifacts run only when sign-in is enabled', () => {
    const admin = stepBlock('Run Post-Deploy E2E Tests (Admin)');
    expect(admin).toContain("if: env.DEV_E2E_ADMIN_SIGN_IN == 'enabled'");
    expect(admin).toContain(
      'TEST_ADMIN_PASSWORD: ${{ steps.config.outputs.e2e_admin_password }}'
    );
    expect(stepBlock('Upload Admin E2E Test Report')).toContain(
      "if: always() && env.DEV_E2E_ADMIN_SIGN_IN == 'enabled'"
    );
    const env = { DEV_E2E_ADMIN_USERNAME: 'fixture-user@example.invalid' };
    const ok = runStep(
      VERIFY,
      env,
      `case "$1" in ssm) echo fixture-pool ;; *) echo False ;; esac`
    );
    for (const line of [
      'Admin login check: **NOT PERFORMED**',
      'Authenticated admin API check: **NOT PERFORMED**',
      'Admin E2E suite and its report artifact: **NOT PERFORMED**',
    ]) {
      expect(ok.summary).toContain(line);
    }
  });

  test('DEV Terraform runs without the output-capturing wrapper', () => {
    const start = workflow.indexOf('\n  deploy-infrastructure-dev:\n');
    const end = workflow.indexOf('\n  deploy-infrastructure-prd:\n');
    const dev = workflow.slice(start, end);
    const setup = dev.slice(
      dev.indexOf('- name: Setup Terraform (cached)'),
      dev.indexOf('- name: Configure AWS credentials (OIDC)')
    );
    expect(setup).toContain("terraform-wrapper: 'false'");
    for (const path of [
      'scripts/deploy_passkey_infrastructure.sh',
      'scripts/rotate_dev_access.py',
    ]) {
      expect(readFileSync(path, 'utf8')).toContain('terraform-bin');
    }
  });
});
