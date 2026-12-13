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
import { verifyAwsAdminApi } from '../e2e/global-teardown';
import type { CleanupHttpClient } from '../e2e/utils/awsCleanup';
import { SafeE2EError } from '../e2e/utils/safeErrors';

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
    const literal = devMain.match(
      /^\s*e2e_test_user_enabled\s*=\s*(true|false)\s*$/m
    )?.[1];
    expect(literal).toBeTruthy();
    const mode = literal === 'true' ? 'enabled' : 'disabled';
    expect(workflow).toMatch(
      new RegExp(`^ {2}DEV_E2E_ADMIN_SIGN_IN: '${mode}'$`, 'm')
    );
    expect(workflow.match(/^ {2}DEV_E2E_ADMIN_SIGN_IN:/gm)).toHaveLength(1);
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
      '- name: Upload Public E2E Test Summary',
      `- name: ${VERIFY}`,
      '- name: Run Post-Deploy E2E Tests (Admin)',
      '- name: Upload Admin E2E Test Summary',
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
    expect(admin).toContain('E2E_ADMIN_API_CHECK: required');
    const upload = stepBlock('Upload Admin E2E Test Summary');
    // 実行ステップが skip されたら (無効時・前段の失敗時) 同名ファイルを上げない
    expect(upload).toContain(
      "if: always() && env.DEV_E2E_ADMIN_SIGN_IN == 'enabled' && steps.e2e_admin.outcome != 'skipped'"
    );
    expect(admin).toContain('id: e2e_admin');
    expect(stepBlock('Upload Public E2E Test Summary')).toContain(
      "if: always() && steps.e2e_public.outcome != 'skipped'"
    );
    expect(stepBlock('Run Post-Deploy E2E Tests (Public)')).toContain(
      'id: e2e_public'
    );
    // 開始前に出力先を空にする (以前の同名サマリーを残さない)
    expect(stepBlock('Reset E2E safe summaries')).toContain(
      'run: rm -rf "$RUNNER_TEMP/e2e-safe-summary"'
    );
    expect(e2eJob.indexOf('- name: Reset E2E safe summaries')).toBeLessThan(
      e2eJob.indexOf('- name: Run Post-Deploy E2E Tests (Public)')
    );
    // 今回の Admin 実行が書いたサマリーだけを上げる (共有レポートは上げない)
    expect(upload).toContain(
      'path: ${{ runner.temp }}/e2e-safe-summary/admin.json'
    );
    expect(upload).not.toContain('playwright-report-aws');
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

// The Admin step env as the workflow builds it from the config step outputs.
function adminStepEnv(output: string): NodeJS.ProcessEnv {
  const outputs = Object.fromEntries(
    output
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [
        line.slice(0, line.indexOf('=')),
        line.slice(line.indexOf('=') + 1),
      ])
  );
  const env: NodeJS.ProcessEnv = {};
  const block = stepBlock('Run Post-Deploy E2E Tests (Admin)');
  const envLines = block.slice(block.indexOf('\n        env:\n')).split('\n');
  for (const line of envLines) {
    const m = line.match(/^ {10}([A-Z0-9_]+): (.+)$/);
    if (!m) continue;
    const ref = m[2].match(
      /^\$\{\{ steps\.config\.outputs\.([a-z0-9_]+) \}\}$/
    );
    if (ref) env[m[1]] = outputs[ref[1]] ?? '';
    else if (!m[2].includes('${{')) env[m[1]] = m[2].replace(/^'|'$/g, '');
  }
  return env;
}

// Runs the teardown admin API check (read-only list) with fake login and HTTP.
async function adminApiCheck(env: NodeJS.ProcessEnv, listStatus: number) {
  const calls: string[] = [];
  const http: CleanupHttpClient = {
    get: async (url) => {
      calls.push(`GET ${url}`);
      return {
        ok: () => listStatus >= 200 && listStatus < 300,
        status: () => listStatus,
        json: async () => ({ items: [] }),
      };
    },
    delete: async (url) => {
      calls.push(`DELETE ${url}`);
      return { ok: () => true, status: () => 204, json: async () => null };
    },
  };
  const error = await verifyAwsAdminApi({
    env,
    selectedProjects: ['admin-chromium'],
    adminBaseURL: 'https://dev.example.test/admin/',
    obtainSession: async (_url, email, password) => {
      calls.push(`login ${email === env.TEST_ADMIN_EMAIL && !!password}`);
      return { idToken: 'fixture-id-token', cookies: [] };
    },
    createClient: async () => ({ http, dispose: async () => {} }),
    log: () => {},
  }).then(
    () => null,
    (e: unknown) => e
  );
  return { error, calls };
}

describe('enabled sign-in: workflow outputs feed the required admin API check', () => {
  test('SSM credentials reach login and the read-only list; a 401 fails; nothing is deleted', async () => {
    const config = runStep(
      CONFIG,
      { DEV_E2E_ADMIN_SIGN_IN: 'enabled' },
      fakeSsm
    );
    expect(config.status, config.stdout).toBe(0);
    const env = adminStepEnv(config.output);
    expect(env.E2E_ADMIN_API_CHECK).toBe('required');
    expect(env.TEST_ADMIN_EMAIL).toBe('fixture-user@example.invalid');
    expect(env.TEST_ADMIN_PASSWORD).toBe('fixture-secret-value');

    const ok = await adminApiCheck(env, 200);
    expect(ok.error).toBeNull();
    expect(ok.calls[0]).toBe('login true');
    expect(ok.calls.filter((c) => c.startsWith('GET ')).length).toBe(2);

    const denied = await adminApiCheck(env, 401);
    expect(denied.error).toBeInstanceOf(SafeE2EError);
    expect(String((denied.error as Error).message)).not.toContain(
      'fixture-secret'
    );
    for (const run of [ok, denied]) {
      expect(run.calls.some((c) => c.startsWith('DELETE '))).toBe(false);
    }
  });

  test('an unreadable SSM credential fails the admin check instead of skipping it', async () => {
    // config が失敗すれば、if: に always() を持たない Admin 実行は走らず、
    // そのアップロードも Admin 実行が skip なら上げない
    const admin = stepBlock('Run Post-Deploy E2E Tests (Admin)');
    expect(admin).not.toContain('always()');
    expect(admin).not.toContain('continue-on-error');
    expect(stepBlock('Upload Admin E2E Test Summary')).toContain(
      "steps.e2e_admin.outcome != 'skipped'"
    );
    expect(stepBlock(CONFIG)).not.toContain('continue-on-error');
    for (const name of ['e2e/admin-email', 'e2e/admin-password']) {
      for (const failure of [
        'echo "(AccessDeniedException) fixture-secret-detail" >&2; exit 254',
        'echo "(ParameterNotFound)" >&2; exit 254',
        'echo',
        'echo None',
      ]) {
        const config = runStep(
          CONFIG,
          { DEV_E2E_ADMIN_SIGN_IN: 'enabled' },
          `case "$*" in
  *${name}*) ${failure}; exit ;;
  *e2e/admin-password*) echo fixture-secret-value ;;
  *e2e/admin-email*) echo fixture-user@example.invalid ;;
  *) echo fixture-config ;;
esac`
        );
        const label = `${name}: ${failure}`;
        // 旧実装 (|| echo "") はここで exit 0 と空の資格情報を出していた
        expect(config.status, label).not.toBe(0);
        expect(config.output, label).toBe('');
        const visible = config.stdout
          .split('\n')
          .filter((line) => !line.startsWith('::add-mask::'))
          .join('\n');
        expect(visible, label).not.toContain('fixture-secret');
        expect(visible, label).not.toContain('fixture-user@example.invalid');
        expect(visible, label).toContain(`SSM parameter ${name}`);
        // 万一後続へ進んでも空の資格情報では認証済み検査が成功・skip にならない
        const env = adminStepEnv(config.output);
        expect(env.E2E_ADMIN_API_CHECK).toBe('required');
        expect(env.TEST_ADMIN_PASSWORD).toBe('');
        const result = await adminApiCheck(env, 200);
        expect(result.error).toBeInstanceOf(SafeE2EError);
        expect(result.calls).toEqual([]);
      }
    }
  });
});
