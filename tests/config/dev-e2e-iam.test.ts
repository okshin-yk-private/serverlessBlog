// DEV の Plan、Apply、サイト、管理 E2E の分離契約 (docs/deployment.md)。
// AWS へは接続しない。アカウント・ARN・資格情報はすべて架空値で、実値は出力しない。
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Step = {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
};
type Concurrency = {
  group: string;
  queue?: string;
  'cancel-in-progress'?: boolean | string;
};
type Job = {
  outputs?: Record<string, string>;
  name?: string;
  concurrency?: Concurrency;
  'timeout-minutes'?: number;
  environment?: unknown;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  if?: string;
  steps?: Step[];
};
type Workflow = { concurrency: Concurrency; jobs: Record<string, Job> };

const deployText = readFileSync('.github/workflows/deploy.yml', 'utf8');
const deploy = Bun.YAML.parse(deployText) as Workflow;
const ciSecure = Bun.YAML.parse(
  readFileSync('.github/workflows/ci-secure.yml', 'utf8')
) as Workflow;
const e2e = deploy.jobs['post-deploy-e2e-dev'];
const steps = e2e.steps ?? [];

const ROLE_STEP = 'Verify dedicated DEV E2E role';
const CREDENTIALS_STEP = 'Assume dedicated DEV E2E role (GitHub OIDC)';
const CLEANUP_STEP = 'Remove DEV E2E AWS credentials';
const PRINCIPAL_STEP = 'Verify AWS principal is the dedicated DEV E2E role';
const CONFIG_STEP = 'Get DEV environment config from SSM';
const VERIFY_DISABLED = 'Verify DEV E2E admin stays disabled';
const PUBLIC_RUN = 'Run Post-Deploy E2E Tests (Public)';
const ADMIN_RUN = 'Run Post-Deploy E2E Tests (Admin)';

// 架空のアカウントとロール名 (AWS ドキュメントの例示値)
const FAKE_ACCOUNT = '111122223333';
const OTHER_ACCOUNT = '444455556666';
const ROLE_NAME = 'serverless-blog-dev-e2e';
const GOOD_ARN = `arn:aws:iam::${FAKE_ACCOUNT}:role/${ROLE_NAME}`;

function step(name: string): Step {
  const found = steps.find((s) => s.name === name);
  expect(found, `missing step ${name}`).toBeDefined();
  return found as Step;
}

function stepIndex(name: string): number {
  return steps.findIndex((s) => s.name === name);
}

function allJobs(): [string, string, Job][] {
  return [
    ...Object.entries(deploy.jobs).map(
      ([id, job]) => ['deploy.yml', id, job] as [string, string, Job]
    ),
    ...Object.entries(ciSecure.jobs).map(
      ([id, job]) => ['ci-secure.yml', id, job] as [string, string, Job]
    ),
  ];
}

// Runs a step script in a temporary checkout with fake `aws` / `bun`. Nothing
// leaves the directory, and the directory is removed afterwards.
function runScript(
  script: string,
  env: Record<string, string>,
  options: {
    aws?: string;
    account?: string | null;
    bun?: string;
    credentials?: boolean;
  } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-e2e-iam-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    mkdirSync(join(dir, 'scripts'));
    if (options.account !== null) {
      writeFileSync(
        join(dir, 'scripts', 'rotate_dev_access.py'),
        `PREFIX = "/serverless-blog/dev"\nDEV_ACCOUNT = "${options.account ?? FAKE_ACCOUNT}"\n`
      );
    }
    writeFileSync(
      join(bin, 'aws'),
      `#!/bin/bash\necho "$*" >> "${dir}/calls"\n${options.aws ?? 'exit 99'}\n`
    );
    writeFileSync(
      join(bin, 'bun'),
      `#!/bin/bash\n${options.bun ?? 'env > "$DUMP_FILE"'}\n`
    );
    chmodSync(join(bin, 'aws'), 0o700);
    chmodSync(join(bin, 'bun'), 0o700);
    for (const file of ['output', 'summary', 'calls', 'env-dump']) {
      writeFileSync(join(dir, file), '');
    }
    const credentialsFile = join(dir, 'dev-e2e-aws', 'credentials');
    if (options.credentials) {
      mkdirSync(join(dir, 'dev-e2e-aws'));
      writeFileSync(credentialsFile, '[dev-e2e]\nfixture-credentials\n');
    }
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        GITHUB_OUTPUT: join(dir, 'output'),
        GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        DUMP_FILE: join(dir, 'env-dump'),
        RUNNER_TEMP: dir,
        ...(options.credentials
          ? { AWS_SHARED_CREDENTIALS_FILE: credentialsFile }
          : {}),
        ...env,
      },
    });
    const read = (file: string) => readFileSync(join(dir, file), 'utf8');
    return {
      status: result.status,
      // GitHub は ::add-mask:: 行そのものを表示しないので、見える出力から除く
      log: (result.stdout + result.stderr)
        .split('\n')
        .filter((line) => !line.startsWith('::add-mask::'))
        .join('\n'),
      masks: (result.stdout + result.stderr)
        .split('\n')
        .filter((line) => line.startsWith('::add-mask::')),
      output: read('output'),
      calls: read('calls'),
      envDump: read('env-dump'),
      summary: read('summary'),
      credentialsLeft: options.credentials
        ? spawnSync('test', ['-e', credentialsFile]).status === 0
        : false,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('only the DEV E2E job moves to dev-e2e and its dedicated role', () => {
  test('the E2E job keeps its id, name and dependencies and uses dev-e2e', () => {
    expect(e2e.name).toBe('Post-Deploy E2E Tests (DEV)');
    expect(e2e.environment).toBe('dev-e2e');
    expect(e2e.permissions).toEqual({
      contents: 'read',
      'id-token': 'write',
    });
    expect(e2e.env).toEqual({
      DEV_E2E_ROLE_NAME: ROLE_NAME,
      AWS_CONFIG_FILE: '/dev/null',
      AWS_PROFILE: 'dev-e2e',
      AWS_EC2_METADATA_DISABLED: 'true',
    });
    expect(e2e.if).toContain(
      "needs.detect-changes.outputs.target-env == 'dev'"
    );
  });

  test('the E2E job reads only AWS_DEV_E2E_ROLE_ARN: no old ARN, variable or static key fallback', () => {
    const job = deployText.slice(
      deployText.indexOf('\n  post-deploy-e2e-dev:\n'),
      deployText.indexOf('\n  post-deploy-smoke-prd:\n')
    );
    const secrets = [...job.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map(
      (m) => m[1]
    );
    expect(secrets.length).toBeGreaterThan(0);
    expect(new Set(secrets)).toEqual(new Set(['AWS_DEV_E2E_ROLE_ARN']));
    const code = job
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    for (const forbidden of [
      'secrets.AWS_ROLE_ARN',
      'vars.',
      'aws-access-key-id',
      'aws-secret-access-key',
      'aws-session-token',
      'role-chaining',
      'web-identity-token-file',
      'AWS_ACCESS_KEY_ID:',
      'AWS_SECRET_ACCESS_KEY:',
      'AWS_SESSION_TOKEN:',
    ]) {
      expect(code, forbidden).not.toContain(forbidden);
    }
    // 専用 secret を読む行に代替値の式 (||) を置かない
    for (const line of code.split('\n').filter((l) => l.includes('secrets.'))) {
      expect(line).not.toContain('||');
      expect(line).not.toContain('&&');
    }
    expect(step(CREDENTIALS_STEP).env).toEqual({
      DEV_E2E_ROLE_ARN: '${{ secrets.AWS_DEV_E2E_ROLE_ARN }}',
      AWS_SHARED_CREDENTIALS_FILE: '${{ runner.temp }}/dev-e2e-aws/credentials',
    });
    expect(step(ROLE_STEP).env).toEqual({
      DEV_E2E_ROLE_ARN: '${{ secrets.AWS_DEV_E2E_ROLE_ARN }}',
    });
  });

  test('authentication is GitHub OIDC only, through the reviewed helper (no configure-aws-credentials)', () => {
    // configure-aws-credentials logs the AssumedRoleId and falls back to other
    // credential sources without an OIDC request token (docs/dev-e2e-iam.md).
    const credentials = step(CREDENTIALS_STEP);
    expect(credentials.uses).toBeUndefined();
    expect(credentials.run).toBe('python3 -I scripts/ci/dev_e2e_auth.py');
    expect(JSON.stringify(e2e)).not.toContain('configure-aws-credentials');
    const helper = readFileSync('scripts/ci/dev_e2e_auth.py', 'utf8');
    expect(helper).toContain('SESSION_PREFIX = "GitHubActions-E2E-DEV"');
    expect(helper).toContain('f"{SESSION_PREFIX}-{run_id}-{attempt}"');
    expect(helper).toContain('DURATION_SECONDS = 1800');
    expect(helper).toContain('AUDIENCE = "sts.amazonaws.com"');
    expect(helper).toContain('ENVIRONMENT = "dev-e2e"');
    expect(helper).toContain('REF = "refs/heads/develop"');
    // 標準ライブラリだけ (新しい依存なし)。AWS SDK・CLI の認証情報探索を使わない。
    for (const forbidden of ['boto', 'botocore', 'subprocess', 'requests']) {
      expect(helper).not.toMatch(
        new RegExp(`^import ${forbidden}|^from ${forbidden}`, 'm')
      );
    }
  });

  test('the helper passes its isolated tests (fictitious OIDC and STS)', () => {
    const result = spawnSync('python3', ['scripts/ci/dev_e2e_auth.test.py'], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toMatch(/Ran \d+ tests/);
    expect(result.stderr).toContain('OK');
  });

  test('temporary credentials are removed when no later step needs them', () => {
    const config = step(CONFIG_STEP).run as string;
    expect(config).toContain(
      'if [ "$DEV_E2E_ADMIN_SIGN_IN" == "enabled" ] && [ -n "${AWS_SHARED_CREDENTIALS_FILE:-}" ]; then'
    );
    expect(step(VERIFY_DISABLED).run).toContain('trap remove_credentials EXIT');
    const cleanup = step(CLEANUP_STEP);
    expect(cleanup.if).toBe('always()');
    expect(cleanup.run).toBe('rm -rf -- "$RUNNER_TEMP/dev-e2e-aws"');
    expect(stepIndex(CLEANUP_STEP)).toBe(steps.length - 1);
  });

  test('role check, credentials, principal check and SSM run in that order before any browser', () => {
    const order = [
      ROLE_STEP,
      CREDENTIALS_STEP,
      PRINCIPAL_STEP,
      CONFIG_STEP,
      PUBLIC_RUN,
      VERIFY_DISABLED,
      ADMIN_RUN,
    ].map(stepIndex);
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const name of [ROLE_STEP, PRINCIPAL_STEP, CONFIG_STEP]) {
      expect(step(name).if, name).toBeUndefined();
      expect(JSON.stringify(step(name))).not.toContain('continue-on-error');
    }
    expect(
      steps.filter((s) => s.run?.includes('dev_e2e_auth.py'))
    ).toHaveLength(1);
  });

  test('no other job uses dev-e2e or the dedicated role, and no new job requests id-token', () => {
    const idToken: string[] = [];
    for (const [file, id, job] of allJobs()) {
      if (job.permissions?.['id-token'] === 'write')
        idToken.push(`${file}:${id}`);
      if (id === 'post-deploy-e2e-dev') continue;
      expect(job.environment, id).not.toBe('dev-e2e');
      expect(JSON.stringify(job), id).not.toContain('AWS_DEV_E2E_ROLE_ARN');
    }
    expect(idToken.sort()).toEqual(
      [
        'ci-secure.yml:terraform-plan-dev',
        'ci-secure.yml:terraform-plan-prd',
        'deploy.yml:deploy-infrastructure-dev',
        'deploy.yml:deploy-infrastructure-prd',
        'deploy.yml:build-frontend-admin',
        'deploy.yml:deploy-admin-dev',
        'deploy.yml:deploy-admin-prd',
        'deploy.yml:build-astro',
        'deploy.yml:deploy-astro-dev',
        'deploy.yml:deploy-astro-prd',
        'deploy.yml:post-deploy-e2e-dev',
      ].sort()
    );
    // 他の workflow も専用ロールや id-token を持たない
    const others = spawnSync('git', ['ls-files', '.github/workflows'], {
      encoding: 'utf8',
    })
      .stdout.split('\n')
      .filter((f) => /\.ya?ml$/.test(f))
      .filter((f) => !/\/(deploy|ci-secure)\.yml$/.test(f));
    expect(others.length).toBeGreaterThan(0);
    for (const file of others) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toContain('AWS_DEV_E2E_ROLE_ARN');
      expect(text, file).not.toMatch(
        /dev-(?:apply|site)|AWS_DEV_(?:APPLY|SITE)_ROLE_ARN|dev_oidc_auth|pull_request_target:|id-token:\s*write|environment:\s*\$\{\{/i
      );
      expect(text, file).not.toMatch(/environment:\s*dev-e2e/);
    }
  });

  test('the expected DEV account comes from the existing repository constant', () => {
    const script = step(ROLE_STEP).run as string;
    const parse = script
      .split('\n')
      .find((line) => line.includes('EXPECTED_ACCOUNT=$('));
    expect(parse).toBeDefined();
    // 実ファイルから 12 桁がちょうど1つ得られること (値は出力しない)
    const result = spawnSync(
      'bash',
      ['-c', `${parse}\n[[ "$EXPECTED_ACCOUNT" =~ ^[0-9]{12}$ ]]`],
      { encoding: 'utf8' }
    );
    expect(result.status).toBe(0);
    expect(step(PRINCIPAL_STEP).run).toContain(parse?.trim() as string);
    // workflow / 新規文書にアカウント ID らしい値を直書きしない
    expect(deployText).not.toMatch(/\b\d{12}\b/);
    expect(readFileSync('docs/dev-e2e-iam.md', 'utf8')).not.toMatch(
      /\b\d{12}\b/
    );
  });
});

describe('dedicated role ARN is checked before assuming it (fictitious values)', () => {
  const script = () => step(ROLE_STEP).run as string;
  const base = {
    GITHUB_REF: 'refs/heads/develop',
    DEV_E2E_ROLE_NAME: ROLE_NAME,
  };

  test('the exact dedicated role on develop is accepted without printing it', () => {
    const result = runScript(script(), { ...base, DEV_E2E_ROLE_ARN: GOOD_ARN });
    expect(result.status, result.log).toBe(0);
    expect(result.log).not.toContain(FAKE_ACCOUNT);
    expect(result.log).not.toContain('arn:aws');
    expect(result.calls).toBe('');
  });

  for (const [label, arn] of [
    ['missing secret', ''],
    [
      'DEV administrator role',
      `arn:aws:iam::${FAKE_ACCOUNT}:role/GitHubActions-Deploy-Dev-Role`,
    ],
    ['other account', `arn:aws:iam::${OTHER_ACCOUNT}:role/${ROLE_NAME}`],
    ['role with a path', `arn:aws:iam::${FAKE_ACCOUNT}:role/e2e/${ROLE_NAME}`],
    ['name prefix', `arn:aws:iam::${FAKE_ACCOUNT}:role/${ROLE_NAME}-admin`],
    ['name suffix', `arn:aws:iam::${FAKE_ACCOUNT}:role/x-${ROLE_NAME}`],
    [
      'other partition',
      `arn:aws-us-gov:iam::${FAKE_ACCOUNT}:role/${ROLE_NAME}`,
    ],
    ['trailing space', `${GOOD_ARN} `],
    ['trailing newline', `${GOOD_ARN}\n`],
    ['user instead of role', `arn:aws:iam::${FAKE_ACCOUNT}:user/${ROLE_NAME}`],
    ['wildcard', `arn:aws:iam::${FAKE_ACCOUNT}:role/*`],
  ]) {
    test(`${label} is rejected`, () => {
      const result = runScript(script(), { ...base, DEV_E2E_ROLE_ARN: arn });
      expect(result.status).not.toBe(0);
      expect(result.log).toContain(
        'AWS_DEV_E2E_ROLE_ARN is missing or is not the dedicated DEV E2E role'
      );
      expect(result.log).not.toContain(FAKE_ACCOUNT);
      expect(result.log).not.toContain(OTHER_ACCOUNT);
    });
  }

  for (const ref of [
    'refs/heads/main',
    'refs/heads/feature/x',
    'refs/tags/v1',
    'refs/pull/1/merge',
    '',
  ]) {
    test(`ref '${ref}' is rejected even with the right ARN`, () => {
      const result = runScript(script(), {
        ...base,
        GITHUB_REF: ref,
        DEV_E2E_ROLE_ARN: GOOD_ARN,
      });
      expect(result.status).not.toBe(0);
      expect(result.log).toContain('DEV E2E runs only on refs/heads/develop');
    });
  }

  for (const [label, account] of [
    ['missing account constant', null],
    ['malformed account constant', '12345'],
  ] as const) {
    test(`${label} fails closed`, () => {
      const result = runScript(
        script(),
        { ...base, DEV_E2E_ROLE_ARN: `arn:aws:iam:::role/${ROLE_NAME}` },
        { account }
      );
      expect(result.status).not.toBe(0);
    });
  }

  test('an empty role name fails closed', () => {
    const result = runScript(script(), {
      ...base,
      DEV_E2E_ROLE_NAME: '',
      DEV_E2E_ROLE_ARN: `arn:aws:iam::${FAKE_ACCOUNT}:role/`,
    });
    expect(result.status).not.toBe(0);
  });
});

describe('the authenticated principal is checked without disclosing it (fictitious values)', () => {
  const script = () => step(PRINCIPAL_STEP).run as string;
  const env = {
    DEV_E2E_ROLE_NAME: ROLE_NAME,
    GITHUB_RUN_ID: '1234567890',
    GITHUB_RUN_ATTEMPT: '2',
  };
  const session = 'GitHubActions-E2E-DEV-1234567890-2';
  const principal = (arn: string) =>
    `case "$*" in "sts get-caller-identity --query Arn --output text") echo "${arn}" ;; *) exit 99 ;; esac`;

  test('the dedicated role session of this run attempt passes', () => {
    const result = runScript(script(), env, {
      aws: principal(
        `arn:aws:sts::${FAKE_ACCOUNT}:assumed-role/${ROLE_NAME}/${session}`
      ),
    });
    expect(result.status, result.log).toBe(0);
    expect(result.log).not.toContain(FAKE_ACCOUNT);
    expect(result.log).not.toContain('arn:aws');
  });

  for (const [label, aws] of [
    [
      'DEV administrator role',
      principal(
        `arn:aws:sts::${FAKE_ACCOUNT}:assumed-role/GitHubActions-Deploy-Dev-Role/${session}`
      ),
    ],
    [
      'other account',
      principal(
        `arn:aws:sts::${OTHER_ACCOUNT}:assumed-role/${ROLE_NAME}/${session}`
      ),
    ],
    [
      'other run attempt',
      principal(
        `arn:aws:sts::${FAKE_ACCOUNT}:assumed-role/${ROLE_NAME}/GitHubActions-E2E-DEV-1234567890-1`
      ),
    ],
    [
      'old fixed session name',
      principal(
        `arn:aws:sts::${FAKE_ACCOUNT}:assumed-role/${ROLE_NAME}/GitHubActions-E2E-DEV`
      ),
    ],
    ['IAM user', principal(`arn:aws:iam::${FAKE_ACCOUNT}:user/${ROLE_NAME}`)],
    ['empty identity', 'echo'],
    [
      'nul byte in principal',
      `/usr/bin/python3 -c 'import sys; sys.stdout.buffer.write(b"arn:aws:sts::${FAKE_ACCOUNT}:assumed-role/${ROLE_NAME}/${session}\\x00\\n")'`,
    ],
    [
      'newline in principal',
      `printf 'arn:aws:sts::${FAKE_ACCOUNT}:assumed-role/${ROLE_NAME}/${session}\\nextra\\n'`,
    ],
    [
      'STS failure with an ARN in the error',
      `echo "arn:aws:sts::${OTHER_ACCOUNT}:assumed-role/x/y is not authorized" >&2; exit 254`,
    ],
    ['no credentials', 'echo "Unable to locate credentials" >&2; exit 253'],
  ]) {
    test(`${label} fails without disclosing the principal`, () => {
      const result = runScript(script(), env, { aws });
      expect(result.status).not.toBe(0);
      expect(result.log).not.toContain(FAKE_ACCOUNT);
      expect(result.log).not.toContain(OTHER_ACCOUNT);
      expect(result.log).not.toContain('arn:aws');
      expect(result.log).not.toContain('null byte');
    });
  }
});

describe('SSM reads are mode-specific, exact and fail closed (fictitious values)', () => {
  const script = () => step(CONFIG_STEP).run as string;
  const values = `case "$*" in
  *e2e/admin-password*) echo fixture-secret-password ;;
  *e2e/admin-email*) echo fixture-user@example.invalid ;;
  *basic-auth/password*) echo fixture-basic-secret ;;
  *) echo fixture-config ;;
esac`;
  const names = (calls: string) =>
    calls
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.match(/--name (\S+)/)?.[1]);

  test('enabled reads exactly the five parameters with GetParameter only', () => {
    const result = runScript(
      script(),
      { DEV_E2E_ADMIN_SIGN_IN: 'enabled' },
      { aws: values }
    );
    expect(result.status, result.log).toBe(0);
    expect(names(result.calls)).toEqual([
      '/serverless-blog/dev/cdn/public-url',
      '/serverless-blog/dev/basic-auth/username',
      '/serverless-blog/dev/basic-auth/password',
      '/serverless-blog/dev/e2e/admin-email',
      '/serverless-blog/dev/e2e/admin-password',
    ]);
    for (const line of result.calls.trim().split('\n')) {
      expect(line.startsWith('ssm get-parameter --name ')).toBe(true);
    }
    // SecureString だけ復号を要求する
    expect(result.calls).not.toMatch(
      /(public-url|basic-auth\/username) .*--with-decryption/
    );
    expect(result.log).not.toContain('fixture-secret');
    expect(result.log).not.toContain('fixture-basic-secret');
    // 秘密値は出力より前にマスクされる
    for (const secret of [
      'fixture-basic-secret',
      'fixture-user@example.invalid',
      'fixture-secret-password',
    ]) {
      expect(result.masks).toContain(`::add-mask::${secret}`);
    }
  });

  test('disabled reads only the three shared parameters; the check adds only the pool id', () => {
    const result = runScript(
      script(),
      { DEV_E2E_ADMIN_SIGN_IN: 'disabled' },
      { aws: values }
    );
    expect(result.status, result.log).toBe(0);
    expect(names(result.calls)).toEqual([
      '/serverless-blog/dev/cdn/public-url',
      '/serverless-blog/dev/basic-auth/username',
      '/serverless-blog/dev/basic-auth/password',
    ]);
    const verify = step(VERIFY_DISABLED).run as string;
    expect(verify.match(/aws ssm get-parameter --name "([^"]+)"/g)).toEqual([
      'aws ssm get-parameter --name "/serverless-blog/dev/cognito/user-pool-id"',
    ]);
  });

  test('the job never uses multi-value, path, history or write SSM calls', () => {
    const job = steps.map((s) => s.run ?? '').join('\n');
    for (const forbidden of [
      'get-parameters',
      'get-parameters-by-path',
      'get-parameter-history',
      'describe-parameters',
      'put-parameter',
      '--recursive',
      'kms ',
      'sts assume-role',
    ]) {
      expect(job, forbidden).not.toContain(forbidden);
    }
  });

  for (const name of [
    'cdn/public-url',
    'basic-auth/username',
    'basic-auth/password',
    'e2e/admin-email',
    'e2e/admin-password',
  ]) {
    for (const [label, failure] of [
      ['read error', 'echo "AccessDenied fixture-secret-arn" >&2; exit 254'],
      ['empty value', 'echo'],
      ['None', 'echo None'],
    ]) {
      test(`${name}: ${label} fails the config step without outputs`, () => {
        const result = runScript(
          script(),
          { DEV_E2E_ADMIN_SIGN_IN: 'enabled' },
          {
            aws: `case "$*" in *"/serverless-blog/dev/${name} "*) ${failure}; exit ;; esac\n${values}`,
          }
        );
        expect(result.status).not.toBe(0);
        expect(result.output).toBe('');
        expect(result.log).toContain(`SSM parameter ${name}`);
        expect(result.log).not.toContain('fixture-secret');
        expect(result.log).not.toContain('fixture-basic-secret');
      });
    }
  }
});

describe('browser runs get no AWS credentials or OIDC request values', () => {
  const leaked = {
    AWS_ACCESS_KEY_ID: 'fixture-access-key',
    AWS_SECRET_ACCESS_KEY: 'fixture-secret-key',
    AWS_SESSION_TOKEN: 'fixture-session-token',
    AWS_PROFILE: 'fixture-profile',
    AWS_ROLE_ARN: 'fixture-role',
    AWS_WEB_IDENTITY_TOKEN_FILE: 'fixture-token-file',
    AWS_SHARED_CREDENTIALS_FILE: '/fixture/credentials',
    AWS_CONFIG_FILE: '/fixture/config',
    AWS_REGION: 'fixture-region',
    AWS_DEFAULT_REGION: 'fixture-region',
    AWS_EC2_METADATA_DISABLED: 'fixture-true',
    AWS_CONTAINER_CREDENTIALS_FULL_URI: 'https://fixture.invalid/creds',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://fixture.invalid/token',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture-request-token',
  };

  for (const name of [PUBLIC_RUN, ADMIN_RUN]) {
    test(`${name} starts Playwright without them`, () => {
      const result = runScript(step(name).run as string, {
        ...leaked,
        E2E_SAFE_SUMMARY_FILE: '/nonexistent/summary.json',
        BASE_URL: 'https://fixture.invalid',
      });
      expect(result.status, result.log).toBe(0);
      expect(result.envDump).toContain('BASE_URL=https://fixture.invalid');
      for (const key of Object.keys(leaked)) {
        expect(result.envDump).not.toContain(`${key}=`);
      }
      expect(result.envDump).not.toContain('fixture-');
    });
  }

  test('AWS steps use only the job credentials file, never environment keys', () => {
    for (const name of [
      CREDENTIALS_STEP,
      PRINCIPAL_STEP,
      CONFIG_STEP,
      VERIFY_DISABLED,
    ]) {
      expect(step(name).env?.AWS_SHARED_CREDENTIALS_FILE, name).toBe(
        '${{ runner.temp }}/dev-e2e-aws/credentials'
      );
    }
    // 他のステップ (ブラウザ実行を含む) には認証情報ファイルの場所を渡さない
    for (const s of steps) {
      if (
        [
          CREDENTIALS_STEP,
          PRINCIPAL_STEP,
          CONFIG_STEP,
          VERIFY_DISABLED,
        ].includes(s.name ?? '')
      )
        continue;
      expect(
        Object.keys(s.env ?? {}).filter((k) => k.startsWith('AWS_')),
        s.name
      ).toEqual([]);
    }
    for (const name of [PRINCIPAL_STEP, CONFIG_STEP, VERIFY_DISABLED]) {
      expect(step(name).run, name).toContain('set -o pipefail');
      expect(step(name).run, name).toContain(
        'AWS_REGION|AWS_CONFIG_FILE|AWS_PROFILE|AWS_EC2_METADATA_DISABLED|AWS_SHARED_CREDENTIALS_FILE'
      );
      expect(step(name).run, name).toContain(
        'AWS_*|ACTIONS_ID_TOKEN_*|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|http_proxy|https_proxy|all_proxy|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE'
      );
    }
    // 認証情報を GITHUB_ENV へ書き出さない
    expect(steps.map((s) => s.run ?? '').join('\n')).not.toContain(
      'GITHUB_ENV'
    );
  });

  test('AWS CLI steps scrub endpoint overrides, proxies, CA overrides, and stray credentials', () => {
    const allowedEnv = {
      AWS_REGION: 'ap-northeast-1',
      AWS_CONFIG_FILE: '/dev/null',
      AWS_PROFILE: 'dev-e2e',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_SHARED_CREDENTIALS_FILE: '/fixture/credentials',
    };
    const pollutedEnv = {
      AWS_ENDPOINT_URL: 'https://fixture-endpoint.invalid',
      AWS_ENDPOINT_URL_STS: 'https://fixture-sts.invalid',
      AWS_ENDPOINT_URL_SSM: 'https://fixture-ssm.invalid',
      AWS_ENDPOINT_URL_COGNITO_IDP: 'https://fixture-cognito.invalid',
      AWS_CA_BUNDLE: '/fixture/ca.pem',
      AWS_DEFAULT_REGION: 'us-east-1',
      AWS_DEFAULT_PROFILE: 'default',
      AWS_ACCESS_KEY_ID: 'fixture-access-key',
      AWS_SECRET_ACCESS_KEY: 'fixture-secret-key',
      AWS_SESSION_TOKEN: 'fixture-session-token',
      AWS_WEB_IDENTITY_TOKEN_FILE: '/fixture/token',
      AWS_ROLE_ARN: 'fixture-role',
      AWS_CONTAINER_CREDENTIALS_FULL_URI: 'https://fixture.invalid/creds',
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/creds',
      HTTP_PROXY: 'http://127.0.0.1:9999',
      HTTPS_PROXY: 'http://127.0.0.1:9999',
      ALL_PROXY: 'http://127.0.0.1:9999',
      http_proxy: 'http://127.0.0.1:9999',
      https_proxy: 'http://127.0.0.1:9999',
      all_proxy: 'http://127.0.0.1:9999',
      REQUESTS_CA_BUNDLE: '/fixture/requests-ca.pem',
      CURL_CA_BUNDLE: '/fixture/curl-ca.pem',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://fixture.invalid/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture-request-token',
    };
    const cases: [string, Record<string, string>, string][] = [
      [
        PRINCIPAL_STEP,
        {
          DEV_E2E_ROLE_NAME: ROLE_NAME,
          GITHUB_RUN_ID: '1234567890',
          GITHUB_RUN_ATTEMPT: '2',
        },
        `env > "$DUMP_FILE"\necho "arn:aws:sts::${FAKE_ACCOUNT}:assumed-role/${ROLE_NAME}/GitHubActions-E2E-DEV-1234567890-2"`,
      ],
      [
        CONFIG_STEP,
        { DEV_E2E_ADMIN_SIGN_IN: 'disabled' },
        'env > "$DUMP_FILE"\necho fixture-config',
      ],
      [
        VERIFY_DISABLED,
        { DEV_E2E_ADMIN_USERNAME: 'fixture-user@example.invalid' },
        'env > "$DUMP_FILE"\ncase "$1" in ssm) echo fixture-pool ;; *) echo False ;; esac',
      ],
    ];
    for (const [name, stepEnv, aws] of cases) {
      const result = runScript(
        step(name).run as string,
        { ...allowedEnv, ...pollutedEnv, ...stepEnv },
        { aws }
      );
      expect(result.status, `${name}: ${result.log}`).toBe(0);
      for (const [key, value] of Object.entries(allowedEnv)) {
        expect(result.envDump, `${name}:${key}`).toContain(`${key}=${value}`);
      }
      for (const key of Object.keys(pollutedEnv)) {
        expect(result.envDump, `${name}:${key}`).not.toContain(`${key}=`);
      }
    }
  });
});

describe('enabled mode removes the credentials before any browser run', () => {
  const values = `case "$*" in *) echo fixture-config ;; esac`;
  test('enabled: the config step deletes the job credentials file', () => {
    const result = runScript(
      step(CONFIG_STEP).run as string,
      { DEV_E2E_ADMIN_SIGN_IN: 'enabled' },
      { aws: values, credentials: true }
    );
    expect(result.status, result.log).toBe(0);
    expect(result.credentialsLeft).toBe(false);
  });
  test('disabled: the file stays for the disabled check, which then deletes it', () => {
    const config = runScript(
      step(CONFIG_STEP).run as string,
      { DEV_E2E_ADMIN_SIGN_IN: 'disabled' },
      { aws: values, credentials: true }
    );
    expect(config.status, config.log).toBe(0);
    expect(config.credentialsLeft).toBe(true);
    for (const cognito of ['echo False', 'echo True', 'exit 254']) {
      const verify = runScript(
        step(VERIFY_DISABLED).run as string,
        { DEV_E2E_ADMIN_USERNAME: 'fixture-user@example.invalid' },
        {
          aws: `case "$1" in ssm) echo fixture-pool ;; *) ${cognito} ;; esac`,
          credentials: true,
        }
      );
      expect(verify.credentialsLeft, cognito).toBe(false);
    }
  });
});

describe('SSM values must be single lines before masking or output (fictitious values)', () => {
  const script = () => step(CONFIG_STEP).run as string;
  const valid = `case "$*" in
  *e2e/admin-password*) echo fixture-secret-password ;;
  *e2e/admin-email*) echo fixture-user@example.invalid ;;
  *basic-auth/password*) echo fixture-basic-secret ;;
  *) echo fixture-config ;;
esac`;
  for (const name of [
    'cdn/public-url',
    'basic-auth/username',
    'basic-auth/password',
    'e2e/admin-email',
    'e2e/admin-password',
  ]) {
    for (const [label, awsCommand] of [
      [
        'an embedded newline and key=value line',
        String.raw`printf 'fixture-secret-a\ninjected=fixture-secret-b\n'`,
      ],
      ['a trailing newline', String.raw`printf 'fixture-secret-a\n\n'`],
      [
        'a carriage return',
        String.raw`printf 'fixture-secret-a\rfixture-secret-b\n'`,
      ],
      ['a tab', String.raw`printf 'fixture-secret-a\tb\n'`],
      ['an escape character', String.raw`printf 'fixture-secret-a\033[2Kb\n'`],
      ['only a newline', String.raw`printf '\n\n'`],
      [
        'a NUL byte',
        String.raw`/usr/bin/python3 -c 'import sys; sys.stdout.buffer.write(b"fixture-secret-a\x00injected\n")'`,
      ],
      [
        'only a NUL byte',
        String.raw`/usr/bin/python3 -c 'import sys; sys.stdout.buffer.write(b"\x00\n")'`,
      ],
      [
        'a C1 control byte',
        String.raw`/usr/bin/python3 -c 'import sys; sys.stdout.buffer.write(b"fixture-secret-a\xc2\x85b\n")'`,
      ],
      [
        'a Unicode line separator',
        String.raw`/usr/bin/python3 -c 'import sys; sys.stdout.buffer.write(b"fixture-secret-a\xe2\x80\xa8b\n")'`,
      ],
      [
        'invalid UTF-8 bytes',
        String.raw`/usr/bin/python3 -c 'import sys; sys.stdout.buffer.write(b"fixture-secret-a\xffb\n")'`,
      ],
      ['non-zero exit with stdout value', 'echo fixture-secret-a; exit 254'],
    ]) {
      test(`${name}: ${label} is rejected before shell storage without output or masks`, () => {
        const result = runScript(
          script(),
          { DEV_E2E_ADMIN_SIGN_IN: 'enabled' },
          {
            aws: `case "$*" in *"/serverless-blog/dev/${name} "*) ${awsCommand}; exit ;; esac\n${valid}`,
          }
        );
        expect(result.status).not.toBe(0);
        expect(result.output).toBe('');
        expect(result.log).toContain(`SSM parameter ${name}`);
        expect(result.log).not.toContain('fixture-secret');
        expect(result.log).not.toContain('fixture-basic-secret');
        expect(result.log).not.toContain('injected=');
        expect(result.log).not.toContain('null byte');
        for (const line of result.masks) {
          expect(line).not.toContain('fixture-secret-a');
        }
      });
    }
  }

  test('a % in a value is escaped for the mask command without duplicate unescaped or empty masks', () => {
    const result = runScript(
      script(),
      { DEV_E2E_ADMIN_SIGN_IN: 'enabled' },
      {
        aws: `case "$*" in *basic-auth/password*) echo 'fixture%basic%25x'; exit 0 ;; *e2e/admin-password*) echo 'fixture%0Asecret%25x'; exit 0 ;; esac\n${valid}`,
      }
    );
    expect(result.status, result.log).toBe(0);
    expect(result.masks).toContain('::add-mask::fixture%25basic%2525x');
    expect(result.masks).not.toContain('::add-mask::fixture%basic%25x');
    expect(result.masks).toContain('::add-mask::fixture%250Asecret%2525x');
    expect(result.masks).not.toContain('::add-mask::fixture%0Asecret%25x');
    expect(result.output).toContain(
      'e2e_admin_password=fixture%0Asecret%25x\n'
    );
    expect(result.output.split('\n').filter(Boolean)).toHaveLength(5);
    expect(result.log).not.toContain('fixture%0Asecret');

    const disabledResult = runScript(
      script(),
      { DEV_E2E_ADMIN_SIGN_IN: 'disabled' },
      { aws: valid }
    );
    expect(disabledResult.status, disabledResult.log).toBe(0);
    expect(disabledResult.masks).not.toContain('::add-mask::');
  });
});

describe('the disabled check validates the pool id and hides raw errors (fictitious values)', () => {
  const script = () => step(VERIFY_DISABLED).run as string;
  const env = { DEV_E2E_ADMIN_USERNAME: 'fixture-user@example.invalid' };

  test('a valid pool and Enabled=False passes and declares the skipped checks', () => {
    const result = runScript(script(), env, {
      aws: `case "$1" in ssm) echo fixture-pool_A1 ;; *) echo False ;; esac`,
    });
    expect(result.status, result.log).toBe(0);
    expect(result.calls).toContain(
      'cognito-idp admin-get-user --user-pool-id fixture-pool_A1 --username fixture-user@example.invalid --query Enabled --output text'
    );
    expect(result.summary).toContain('Enabled=false confirmed');
    expect(result.summary).toContain('Admin login check: **NOT PERFORMED**');
  });

  for (const [label, ssm] of [
    ['empty', 'echo'],
    ['None', 'echo None'],
    ['newline', String.raw`printf 'fixture-pool\nx\n'`],
    ['trailing newline', String.raw`printf 'fixture-pool\n\n'`],
    [
      'nul byte',
      String.raw`/usr/bin/python3 -c 'import sys; sys.stdout.buffer.write(b"dummy\x00test\n")'`,
    ],
    [
      'only a nul byte',
      String.raw`/usr/bin/python3 -c 'import sys; sys.stdout.buffer.write(b"\x00\n")'`,
    ],
    [
      'C1 control',
      String.raw`/usr/bin/python3 -c 'import sys; sys.stdout.buffer.write(b"fixture-pool\xc2\x85\n")'`,
    ],
    [
      'invalid utf-8',
      String.raw`/usr/bin/python3 -c 'import sys; sys.stdout.buffer.write(b"fixture-pool\xff\n")'`,
    ],
    ['unexpected characters', "echo 'fixture pool;x'"],
    ['too long', `echo ${'a'.repeat(56)}`],
    ['non-zero exit with stdout pool', 'echo fixture-pool; exit 254'],
    [
      'SSM error with detail',
      'echo "fixture-detail arn:aws:sts::444455556666:x" >&2; exit 254',
    ],
  ]) {
    test(`pool id ${label}: fails before calling Cognito, without raw stderr`, () => {
      const result = runScript(script(), env, {
        aws: `case "$1" in ssm) ${ssm} ;; *) echo False ;; esac`,
        credentials: true,
      });
      expect(result.status).not.toBe(0);
      expect(result.calls).not.toContain('cognito-idp');
      expect(result.log).not.toContain('fixture-detail');
      expect(result.log).not.toContain('dummy');
      expect(result.log).not.toContain('null byte');
      expect(result.log).not.toContain('arn:aws');
      expect(result.summary).not.toContain('NOT PERFORMED');
      expect(result.credentialsLeft).toBe(false);
    });
  }

  for (const [label, cognito] of [
    ['enabled user', 'echo True'],
    ['unknown state', 'echo None'],
    [
      'nul byte after False',
      String.raw`/usr/bin/python3 -c 'import sys; sys.stdout.buffer.write(b"False\x00\n")'`,
    ],
    ['trailing newline after False', String.raw`printf 'False\n\n'`],
    ['False with non-zero exit', 'echo False; exit 254'],
    [
      'Cognito error with detail',
      'echo "(UserNotFoundException) fixture-detail" >&2; exit 254',
    ],
  ]) {
    test(`${label}: fails without raw stderr or the NOT PERFORMED declaration`, () => {
      const result = runScript(script(), env, {
        aws: `case "$1" in ssm) echo fixture-pool ;; *) ${cognito} ;; esac`,
        credentials: true,
      });
      expect(result.status).not.toBe(0);
      expect(result.log).not.toContain('fixture-detail');
      expect(result.log).not.toContain('null byte');
      expect(result.summary).not.toContain('NOT PERFORMED');
      expect(result.credentialsLeft).toBe(false);
    });
  }
});

describe('deploy path triggers and CI/deploy detection match documented rollout behavior', () => {
  test('standalone dev_e2e_auth.py changes trigger Deploy without changing deploy flags, PRD, or weekly release rules', () => {
    const pushBlock = deployText.slice(
      deployText.indexOf('  push:\n'),
      deployText.indexOf('  workflow_dispatch:\n')
    );
    expect(pushBlock).toContain("- 'scripts/ci/dev_e2e_auth.py'");

    const repo = mkdtempSync(join(tmpdir(), 'dev-e2e-detect-'));
    try {
      const git = (...args: string[]) => {
        const res = spawnSync(
          'git',
          [
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            '-c',
            'commit.gpgsign=false',
            ...args,
          ],
          { cwd: repo, encoding: 'utf8' }
        );
        expect(res.status, res.stderr).toBe(0);
        return res.stdout.trim();
      };
      git('init', '-q');
      writeFileSync(join(repo, 'README.md'), 'init\n');
      git('add', '.');
      git('commit', '-qm', 'base');
      const base = git('rev-parse', 'HEAD');
      mkdirSync(join(repo, 'scripts', 'ci'), { recursive: true });
      writeFileSync(
        join(repo, 'scripts', 'ci', 'dev_e2e_auth.py'),
        'changed\n'
      );
      git('add', '.');
      git('commit', '-qm', 'auth');
      const head = git('rev-parse', 'HEAD');

      const deployRun = spawnSync(
        'bash',
        [`${process.cwd()}/scripts/ci/detect-changes.sh`, 'deploy', base, head],
        { cwd: repo, encoding: 'utf8' }
      );
      expect(deployRun.status, deployRun.stderr).toBe(0);
      expect(deployRun.stdout.trim()).toBe(
        'astro=false\nadmin=false\ninfrastructure=false\ndeploy-scripts=false'
      );

      const ciRun = spawnSync(
        'bash',
        [`${process.cwd()}/scripts/ci/detect-changes.sh`, 'ci', base, head],
        { cwd: repo, encoding: 'utf8' }
      );
      expect(ciRun.status, ciRun.stderr).toBe(0);
      expect(ciRun.stdout.trim()).toBe(
        'astro=true\nadmin=true\ninfrastructure=false\ndeploy-scripts=false\ngo=true\nterraform=true\ndev-routine=true\ndeploy-trigger=true'
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }

    const weeklyCheck = spawnSync(
      'python3',
      [
        '-c',
        'import sys; sys.path.insert(0, "scripts/ci"); import weekly_release; assert weekly_release.administrative_path("scripts/ci/dev_e2e_auth.py") is False',
      ],
      { encoding: 'utf8' }
    );
    expect(weeklyCheck.status, weeklyCheck.stderr).toBe(0);
  });

  test('docs/dev-e2e-iam.md accurately distinguishes PR/merge_group DEV Plan from post-push Apply/delivery', () => {
    const doc = readFileSync('docs/dev-e2e-iam.md', 'utf8');
    expect(doc).toContain('scripts/ci/dev_e2e_auth.py');
    expect(doc).toContain('terraform-plan-dev');
    expect(doc).toContain('merge_group');
    expect(doc).toContain('detect-changes.sh deploy');
    expect(doc).toContain('detect-changes.sh ci');
  });
});

// Evaluate the limited boolean grammar used by these gates without executing
// workflow-supplied expressions. Unknown terms must never silently pass.
function gate(expression: string, values: Record<string, string>) {
  let result = expression
    .replace(/always\(\)/g, '1')
    .replace(/!cancelled\(\)/g, values.cancelled === 'yes' ? '0' : '1')
    .replace(
      /!inputs\.rotate_dev_access/g,
      values.rotate === 'true' ? '0' : '1'
    )
    .replace(
      /([\w.-]+) ([!=]=) ('[^']+'|github\.repository)/g,
      (_, key: string, operator: string, rhs: string) => {
        if (!(key in values)) throw new Error('unknown variable ' + key);
        const equal =
          values[key] ===
          (rhs === 'github.repository' ? 'fixture/repo' : rhs.slice(1, -1));
        return equal === (operator === '==') ? '1' : '0';
      }
    )
    .replace(/\s/g, '');
  while (result.length > 1) {
    const next = result
      .replace(/\(([10])\)/g, '$1')
      .replace(/([10])&&([10])/g, (_, a, b) => (a === '1' ? b : '0'))
      .replace(/(?<!&&)([10])\|\|([10])(?!&&)/g, (_, a, b) =>
        a === '1' ? '1' : b
      );
    if (next === result) throw new Error('unsupported expression ' + result);
    result = next;
  }
  expect(result).toMatch(/^[10]$/);
  return result === '1';
}

const sitePurposes: Record<string, string> = {
  'build-frontend-admin': 'admin-build',
  'deploy-admin-dev': 'admin-pub',
  'build-astro': 'astro-build',
  'deploy-astro-dev': 'astro-pub',
};
const consumers = ['deploy-infrastructure-dev', ...Object.keys(sitePurposes)];
const devContext = {
  'github.event_name': 'push',
  'github.ref': 'refs/heads/develop',
  'inputs.environment': 'dev',
  'needs.detect-changes.result': 'success',
  'needs.detect-changes.outputs.target-env': 'dev',
  'needs.detect-changes.outputs.github-env': 'dev-apply',
  'needs.detect-changes.outputs.site-github-env': 'dev-site',
  'needs.detect-changes.outputs.deploy-infrastructure': 'true',
  'needs.detect-changes.outputs.deploy-astro': 'true',
  'needs.detect-changes.outputs.deploy-frontend': 'true',
  'needs.restore-lambda-binaries.result': 'success',
  'needs.deploy-infrastructure-dev.result': 'success',
  'needs.deploy-infrastructure-prd.result': 'skipped',
  'needs.build-frontend-admin.result': 'success',
  'needs.build-astro.result': 'success',
};
const prodContext = {
  ...devContext,
  'github.ref': 'refs/heads/main',
  'inputs.environment': 'prd',
  'needs.detect-changes.outputs.target-env': 'prd',
  'needs.detect-changes.outputs.github-env': 'prod',
  'needs.detect-changes.outputs.site-github-env': 'prod',
  'needs.deploy-infrastructure-dev.result': 'skipped',
  'needs.deploy-infrastructure-prd.result': 'success',
};

describe('DEV Terraform state serialization', () => {
  test('only the two whole DEV jobs share a fixed multi-pending group', () => {
    for (const [workflow, id, minutes] of [
      [ciSecure, 'terraform-plan-dev', 20],
      [deploy, 'deploy-infrastructure-dev', 30],
    ] as const) {
      const jobs = Object.entries(workflow.jobs)
        .filter(([, job]) => job.concurrency !== undefined)
        .map(([name]) => name);
      expect(jobs).toEqual([id]);
      const job = workflow.jobs[id];
      expect(job.concurrency).toEqual({
        group: 'dev-terraform-state',
        queue: 'max',
      });
      expect(job['timeout-minutes']).toBe(minutes);
      expect(workflow.concurrency.group).not.toBe(job.concurrency!.group);
    }
    expect(deploy.concurrency).toEqual({
      group: 'deploy-${{ github.ref }}',
      'cancel-in-progress': false,
    });
  });

  test('a later workflow can only auto-cancel main CI, including after PR retargeting', () => {
    expect(ciSecure.concurrency.group).toBe(
      "ci-${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}${{ github.event_name == 'pull_request' && github.event.pull_request.base.ref == 'develop' && '-develop' || '' }}"
    );
    const cancel = ciSecure.concurrency['cancel-in-progress'];
    expect(typeof cancel).toBe('string');
    const expression = String(cancel).match(/^\$\{\{([\s\S]+)\}\}$/)![1];
    for (const [event, base, expected] of [
      ['pull_request', 'develop', false],
      ['merge_group', 'refs/heads/develop', false],
      ['pull_request', 'main', true],
      ['merge_group', 'refs/heads/main', true],
      ['merge_group', 'main', true],
      ['merge_group', '', false],
      ['merge_group', 'refs/heads/other', false],
    ] as const) {
      expect(
        gate(expression, {
          'github.event_name': event,
          'github.event.pull_request.base.ref':
            event === 'pull_request' ? base : '',
          'github.event.merge_group.base_ref':
            event === 'merge_group' ? base : '',
        })
      ).toBe(expected);
    }
  });

  test('the shared queue retains native S3 locking and both lock waits', () => {
    const plan = ciSecure.jobs['terraform-plan-dev'].steps!.find(
      (step) => step.id === 'plan'
    )!.run!;
    const script = readFileSync(
      'scripts/deploy_passkey_infrastructure.sh',
      'utf8'
    );
    expect(
      readFileSync('terraform/environments/dev/backend.tf', 'utf8')
    ).toMatch(/use_lockfile\s*=\s*true/);
    expect(plan).toContain(
      'terraform plan -out=tfplan.binary -lock-timeout=5m'
    );
    expect(script).toContain('LOCK_TIMEOUT="-lock-timeout=10m"');
    expect(script).toContain(
      'timed "$stage-plan" terraform_private plan "$LOCK_TIMEOUT"'
    );
    expect(script).toContain(
      'timed "$stage-apply" terraform_private apply "$LOCK_TIMEOUT"'
    );
    expect(plan + script).not.toMatch(/-lock=false|force-unlock/);
  });
});

describe('DEV Plan and routine deployment separation', () => {
  test('only the DEV CI Plan fixes -parallelism=5, exactly once', () => {
    const plan = ciSecure.jobs['terraform-plan-dev'].steps!.find(
      (step) => step.id === 'plan'
    )!.run!;
    const commands = plan.match(/^\s*terraform plan\b.*$/gm) ?? [];
    expect(commands.map((line) => line.trim())).toEqual([
      'terraform plan -out=tfplan.binary -lock-timeout=5m -parallelism=5 -detailed-exitcode -no-color 2>&1 |',
    ]);
    // Every other plan/apply path (PRD Plan, Deploy pre-plan and Apply,
    // other workflows and scripts) keeps Terraform's default parallelism.
    const sources = [
      ...readdirSync('.github/workflows').map((f) => `.github/workflows/${f}`),
      ...readdirSync('.github/actions', { recursive: true })
        .map(String)
        .filter((f) => /\.ya?ml$/.test(f))
        .map((f) => `.github/actions/${f}`),
      'scripts/deploy_passkey_infrastructure.sh',
      'scripts/local-deploy.sh',
    ];
    const hits = sources.flatMap((file) =>
      (readFileSync(file, 'utf8').match(/parallelism/g) ?? []).map(() => file)
    );
    expect(hits).toEqual(['.github/workflows/ci-secure.yml']);
    expect(plan.match(/parallelism/g)).toEqual(['parallelism']);
  });
  test('isolated auth contract', () => {
    const result = spawnSync(
      'python3',
      ['-IS', 'scripts/ci/dev_oidc_auth.test.py'],
      { encoding: 'utf8' }
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toMatch(/Ran [1-9]\d* tests/);
    expect(result.stderr).toContain('OK');
  });
  test('only same-repo develop PR and queue select Plan', () => {
    const job = ciSecure.jobs['terraform-plan-dev'];
    const context = {
      'github.event_name': 'pull_request',
      'github.event.pull_request.head.repo.full_name': 'fixture/repo',
      'needs.setup-labels.result': 'success',
      'needs.setup-labels.outputs.has-terraform': 'true',
      'needs.setup-labels.outputs.dev-routine': 'false',
      'needs.terraform-validate-dev.result': 'success',
      'needs.terraform-build-lambdas.result': 'success',
      'needs.setup-labels.outputs.base-ref': 'develop',
    };
    const fork = {
      'github.event.pull_request.head.repo.full_name': 'fork/repo',
    };
    expect(gate(job.if!, context)).toBe(true);
    expect(
      gate(job.if!, { ...context, ...fork, 'github.event_name': 'merge_group' })
    ).toBe(true);
    for (const bad of [
      fork,
      { 'github.event_name': 'pull_request_target' },
      { 'needs.setup-labels.outputs.base-ref': 'main' },
      { 'needs.setup-labels.outputs.has-terraform': 'false' },
      { 'needs.setup-labels.result': 'failure' },
      { cancelled: 'yes' },
    ]) {
      expect(gate(job.if!, { ...context, ...bad })).toBe(false);
    }
  });
  test('Go only selects the complete trusted DEV path and leaves PRD alone', () => {
    const jobs = ciSecure.jobs;
    const selection = jobs['setup-labels'].outputs!['dev-routine'].replace(
      /^\s*\$\{\{|\}\}\s*$/g,
      ''
    );
    const pending = jobs['setup-labels'].steps!.find(
      (step) => step.id === 'pending'
    )!.if!;
    const events = [
      ['pull_request', 'develop', 'fixture/repo'],
      ['merge_group', 'develop', ''],
      // A fork, main or another event never selects the DEV plan.
      ['pull_request', 'develop', 'fork/repo'],
      ['pull_request_target', 'develop', 'fixture/repo'],
      ['pull_request', 'main', 'fixture/repo'],
      ['merge_group', 'main', ''],
    ];
    // dev-routine, deploy-trigger, outcome and output of the history step, and
    // whether a trusted DEV event then requires the plan.
    const detections = [
      ['true', 'true', 'skipped', '', true],
      ['true', 'false', 'skipped', '', true],
      ['false', 'false', 'skipped', '', false],
      // A site change also requires the plan while infrastructure is undeployed.
      ['false', 'true', 'success', 'true', true],
      ['false', 'true', 'success', 'false', false],
      // A lost or unexpected result is never read as "nothing to plan".
      ['false', 'true', 'success', '', true],
      ['false', 'true', 'success', 'unknown', true],
      ['false', 'true', 'success', 'true\nfalse', true],
      ['false', 'true', 'skipped', '', true],
      ['false', 'true', 'failure', 'false', true],
      ['false', 'true', 'cancelled', 'false', true],
      ['false', 'true', '', 'false', true],
      ['false', '', 'skipped', '', true],
      ['', '', 'skipped', '', true],
      ['', 'false', 'skipped', '', true],
    ] as const;
    for (const [[event, base, repository], detection] of events.flatMap(
      (event) => detections.map((detection) => [event, detection] as const)
    )) {
      const [changed, deployed, outcome, undeployed, required] = detection;
      const context = {
        'github.event_name': event,
        'github.event.pull_request.head.repo.full_name': repository,
        'steps.get-pr.outputs.base-ref': base,
        'steps.frontend-changes.outputs.dev-routine': changed,
        'steps.frontend-changes.outputs.deploy-trigger': deployed,
        'steps.pending.outcome': outcome,
        'steps.pending.outputs.infrastructure': undeployed,
        'needs.setup-labels.outputs.has-terraform': 'false',
        'needs.setup-labels.outputs.base-ref': base,
        'needs.setup-labels.result': 'success',
        'needs.terraform-fmt.result': 'success',
        'needs.terraform-build-lambdas.result': 'success',
        'needs.terraform-validate-dev.result': 'success',
        'needs.terraform-validate-prd.result': 'success',
      };
      // Only trusted DEV events select the plan, and only those that start
      // Deploy read its history.
      const trusted =
        base === 'develop' &&
        (event === 'merge_group' ||
          (event === 'pull_request' && repository === 'fixture/repo'));
      const expected = trusted && required;
      const selected = gate(selection, context);
      expect(selected, JSON.stringify([event, base, detection])).toBe(expected);
      for (const trigger of ['true', 'false', '']) {
        expect(
          gate(pending, {
            ...context,
            'steps.frontend-changes.outputs.deploy-trigger': trigger,
          })
        ).toBe(trusted && changed === 'false' && trigger === 'true');
      }
      const values = {
        ...context,
        'needs.setup-labels.outputs.dev-routine': String(selected),
      };
      for (const name of [
        'terraform-fmt',
        'terraform-build-lambdas',
        'terraform-validate-dev',
        'terraform-plan-dev',
      ]) {
        expect(gate(jobs[name].if!, values)).toBe(expected);
      }
      for (const name of [
        'terraform-validate-prd',
        'terraform-plan-prd',
        'terraform-security-scan',
        'terraform-test-matrix-prep',
      ]) {
        expect(gate(jobs[name].if!, values)).toBe(false);
      }
    }
    const plan = jobs['terraform-plan-dev'].steps!.find(
      (step) => step.id === 'plan'
    )!;
    // The plan step has no switch that can turn a rejection into a warning.
    expect(Object.keys(plan.env!).sort()).toEqual([
      'CANDIDATE_BASE',
      'CANDIDATE_HEAD',
    ]);
    expect(plan.run).not.toMatch(/DEV_ROUTINE|::warning::/);
    const proof = jobs['terraform-plan-dev'].outputs!['routine-passed'].replace(
      /^\s*\$\{\{|\}\}\s*$/g,
      ''
    );
    const ready = Object.fromEntries(
      [
        'download',
        'dev-auth',
        'inputs',
        'init',
        'plan',
        'cleanup-auth',
        'cleanup-plan',
      ].map((id) => {
        expect(
          jobs['terraform-plan-dev'].steps!.some((step) => step.id === id)
        ).toBe(true);
        return [`steps.${id}.outcome`, 'success'];
      })
    );
    ready['steps.plan.outputs.routine-passed'] = 'true';
    expect(gate(proof, ready)).toBe(true);
    for (const key of Object.keys(ready))
      expect(gate(proof, { ...ready, [key]: '' })).toBe(false);
    // A candidate needs the same evidence and a published explanation.
    const candidate = jobs['terraform-plan-dev'].outputs![
      'maintenance-candidate'
    ].replace(/^\s*\$\{\{|\}\}\s*$/g, '');
    const { 'steps.plan.outputs.routine-passed': _, ...evidence } = ready;
    const maintained: Record<string, string> = {
      ...evidence,
      'steps.plan.outputs.decision': 'maintenance',
      'steps.plan.outputs.exitcode': '2',
      'steps.upload-summary.outcome': 'success',
      'steps.comment.outcome': 'success',
    };
    expect(gate(candidate, maintained)).toBe(true);
    for (const key of Object.keys(maintained))
      expect(gate(candidate, { ...maintained, [key]: '' })).toBe(false);
    for (const decision of ['routine', 'prohibited', 'indeterminate'])
      expect(
        gate(candidate, {
          ...maintained,
          'steps.plan.outputs.decision': decision,
        })
      ).toBe(false);
    const verified = jobs['terraform-build-lambdas'].outputs!.verified.replace(
      /^\s*\$\{\{|\}\}\s*$/g,
      ''
    );
    const hit = {
      'steps.cache.outputs.cache-hit': 'true',
      'steps.build.outcome': 'skipped',
      'steps.verify-binaries.outcome': 'success',
      'steps.upload-binaries.outcome': 'success',
    };
    expect(gate(verified, hit)).toBe(true);
    const miss = { ...hit, 'steps.cache.outputs.cache-hit': 'false' };
    expect(gate(verified, miss)).toBe(false);
    expect(gate(verified, { ...miss, 'steps.build.outcome': 'success' })).toBe(
      true
    );
    for (const key of [
      'steps.verify-binaries.outcome',
      'steps.upload-binaries.outcome',
    ])
      expect(gate(verified, { ...hit, [key]: 'skipped' })).toBe(false);
  });

  test('six pinned consumers, step-only secrets and unconditional cleanup', () => {
    expect(
      Object.keys((ciSecure as Workflow & { on: object }).on).sort()
    ).toEqual(['merge_group', 'pull_request']);
    expect(
      Object.keys((deploy as Workflow & { on: object }).on).sort()
    ).toEqual(['push', 'workflow_dispatch']);
    expect(deployText.match(/AWS_DEV_APPLY_ROLE_ARN/g)).toHaveLength(1);
    expect(deployText.match(/AWS_DEV_SITE_ROLE_ARN/g)).toHaveLength(4);
    expect(deployText.match(/DEV_SITE_PURPOSE/g)).toHaveLength(4);
    for (const [file, id, job] of allJobs()) {
      const plan = file === 'ci-secure.yml' && id === 'terraform-plan-dev';
      const shared = id.startsWith('build-');
      const text = JSON.stringify(job);
      if (!plan && !consumers.includes(id)) {
        const remaining =
          file === 'deploy.yml' && id === 'detect-changes'
            ? text
                .replace('github-env=dev-apply', '')
                .replace('site-github-env=dev-site', '')
            : text;
        expect(remaining, id).not.toMatch(
          /dev-(?:apply|site)|AWS_DEV_(?:APPLY|SITE)_ROLE_ARN|dev_oidc_auth/i
        );
        if (file === 'ci-secure.yml' && id === 'dev-decision') {
          // The only computed name outside the DEV consumers. It is this one
          // Environment or empty, and the job cannot request a credential.
          expect(job.permissions).toEqual({});
          expect(job.environment).toMatch(
            /^\$\{\{ .* && needs\.dev-decision-preflight\.outputs\.environment == 'dev-maintenance-decision' && [^|]* && needs\.dev-decision-preflight\.outputs\.environment \|\| '' \}\}$/
          );
          expect(text).not.toMatch(/secrets\.|id-token|aws-actions/);
          continue;
        }
        expect(JSON.stringify(job.environment) ?? '').not.toContain('${{');
        continue;
      }
      const site = id in sitePurposes;
      const siteEnv = '${{ needs.detect-changes.outputs.site-github-env }}';
      expect(job.environment, id).toBe(
        plan ? 'dev' : shared ? siteEnv : site ? 'dev-site' : 'dev-apply'
      );
      const list = job.steps!;
      const helpers = list.filter((s) => s.run?.includes('dev_oidc_auth.py'));
      expect(helpers, id).toHaveLength(id === 'build-astro' ? 3 : 2);
      const auth = helpers[0];
      expect(auth.id).toBe('dev-auth');
      for (const step of helpers.slice(1)) {
        expect(step.run?.match(/dev_oidc_auth\.py/g)).toHaveLength(1);
        expect(step.run).toContain('dev_oidc_auth.py --cleanup');
      }
      expect(auth.run).toBe('python3 -IS scripts/ci/dev_oidc_auth.py');
      if (site) {
        expect(auth.env).toEqual({
          DEV_ROLE_ARN: '${{ secrets.AWS_DEV_SITE_ROLE_ARN }}',
          DEV_SITE_PURPOSE: sitePurposes[id],
          TARGET_ENV: '${{ needs.detect-changes.outputs.target-env }}',
          DEPLOY_ENV: siteEnv,
        });
        expect(text).not.toContain('AWS_DEV_APPLY_ROLE_ARN');
      } else {
        expect(auth.env?.DEV_ROLE_ARN).toBe(
          plan
            ? '${{ secrets.AWS_ROLE_ARN }}'
            : '${{ secrets.AWS_DEV_APPLY_ROLE_ARN }}'
        );
        expect(text).not.toMatch(
          /dev-site|AWS_DEV_SITE_ROLE_ARN|DEV_SITE_PURPOSE/
        );
      }
      expect(text.match(/\bsecrets(?:\.[A-Z]|\[)/g), id).toHaveLength(
        shared ? 2 : 1
      );
      expect(text).not.toMatch(
        /continue-on-error|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_WEB_IDENTITY_TOKEN_FILE/
      );
      const actions = list.filter((s) =>
        s.uses?.startsWith('aws-actions/configure-aws-credentials@')
      );
      expect(actions, id).toHaveLength(shared ? 1 : 0);
      const first = list.findIndex((s) => s.run?.includes('aws ssm'));
      const cleanup = list.findIndex(
        (s) => s.name === 'Remove DEV job credentials'
      );
      expect(first).toBeGreaterThan(list.indexOf(auth));
      expect(cleanup).toBeGreaterThan(first);
      expect(list[cleanup].if).toBe(
        shared
          ? "always() && needs.detect-changes.outputs.target-env == 'dev'"
          : 'always()'
      );
      expect(list[cleanup].env).toEqual({
        DEV_AUTH_SCOPE: '${{ steps.dev-auth.outputs.scope }}',
      });
      expect(list[cleanup].run?.trim()).toBe(
        'unset ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL\n' +
          'python3 -IS scripts/ci/dev_oidc_auth.py --cleanup'
      );
      if (!shared) {
        expect(auth.if).toBeUndefined();
        continue;
      }
      const prod = actions[0];
      expect(prod.with?.['role-to-assume']).toBe('${{ secrets.AWS_ROLE_ARN }}');
      expect(prod.uses).toMatch(/@[a-f0-9]{40}$/);
      const guard = list.findIndex(
        (s) => s.name === 'Require exactly the selected AWS session'
      );
      expect(guard).toBeGreaterThan(list.indexOf(prod));
      expect(guard).toBeLessThan(first);
      expect(gate(list[guard].if!, devContext)).toBe(true);
      expect(gate(list[guard].if!, prodContext)).toBe(false);
      for (const TARGET of ['dev', 'prd']) {
        for (const DEV of ['success', 'failure', 'skipped']) {
          for (const PROD of ['success', 'failure', 'skipped']) {
            const ok =
              TARGET === 'dev' && DEV === 'success' && PROD === 'skipped';
            expect(
              spawnSync('bash', ['-e', '-c', list[guard].run!], {
                env: { TARGET, DEV, PROD },
              }).status
            ).toBe(ok ? 0 : 1);
          }
        }
      }
    }
  });
  for (const id of consumers) {
    test(
      id + ' rejects mismatched contexts and skipped required infrastructure',
      () => {
        const job = deploy.jobs[id];
        const shared = id.startsWith('build-');
        for (const event of ['push', 'workflow_dispatch']) {
          for (const [ctx, isProd] of [
            [devContext, false],
            [prodContext, true],
          ] as const) {
            const context = { ...ctx, 'github.event_name': event };
            expect(gate(job.if!, context)).toBe(!isProd || shared);
            if (shared) {
              for (const step of job.steps!.filter((s) =>
                s.id?.endsWith('-auth')
              )) {
                expect(gate(step.if!, context)).toBe(
                  step.id === (isProd ? 'prod-auth' : 'dev-auth')
                );
              }
            }
          }
        }
        for (const override of [
          { cancelled: 'yes' },
          { 'needs.detect-changes.result': 'failure' },
          { 'needs.detect-changes.outputs.github-env': '' },
          { 'needs.detect-changes.outputs.github-env': 'prod' },
          { 'needs.detect-changes.outputs.github-env': 'dev-site' },
          ...(id in sitePurposes
            ? ['', 'dev', 'dev-apply', 'prod', 'dev-e2e'].map((value) => ({
                'needs.detect-changes.outputs.site-github-env': value,
              }))
            : []),
          { 'needs.detect-changes.outputs.target-env': 'prd' },
          { 'github.ref': 'refs/tags/develop' },
          {
            'github.event_name': 'workflow_dispatch',
            'inputs.environment': 'prd',
          },
          { 'github.event_name': 'workflow_dispatch', rotate: 'true' },
          ...[
            'workflow_run',
            'merge_group',
            'pull_request',
            'pull_request_target',
          ].map((event) => ({ 'github.event_name': event })),
          ...(id === 'deploy-infrastructure-dev'
            ? [{ 'needs.restore-lambda-binaries.result': 'failure' }]
            : [{ 'needs.deploy-infrastructure-dev.result': 'skipped' }]),
        ]) {
          expect(gate(job.if!, { ...devContext, ...override })).toBe(false);
        }
        expect(
          gate(job.if!, {
            ...devContext,
            'needs.detect-changes.outputs.deploy-infrastructure': 'false',
            'needs.deploy-infrastructure-dev.result': 'skipped',
          })
        ).toBe(id !== 'deploy-infrastructure-dev');
      }
    );
  }
});

describe('DEV site credential lifetime', () => {
  for (const [id, dir, artifact] of [
    ['deploy-admin-dev', 'admin-dist', 'frontend-admin-build'],
    ['deploy-astro-dev', 'dist', 'astro-build'],
  ]) {
    test(id + ' checks the local artifact before requesting AWS access', () => {
      const steps = deploy.jobs[id].steps!;
      const download = steps.findIndex((s) =>
        s.uses?.startsWith('actions/download-artifact@')
      );
      const check = steps.findIndex(
        (s) => s.name === 'Check downloaded site files before authentication'
      );
      const auth = steps.findIndex((s) => s.id === 'dev-auth');
      expect(download).toBeGreaterThanOrEqual(0);
      expect(steps[download].with).toEqual({ name: artifact, path: dir + '/' });
      expect(download).toBeLessThan(check);
      expect(check).toBeLessThan(auth);
      for (const s of steps.slice(0, auth)) {
        expect(s.if).toBeUndefined();
        if (s.uses) {
          expect(s.env).toEqual({
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: '',
            ACTIONS_ID_TOKEN_REQUEST_URL: '',
          });
        }
      }
      const cleanup = steps.findIndex(
        (s) => s.name === 'Remove DEV job credentials'
      );
      const invalidate = steps.findIndex((s) =>
        s.run?.includes('aws cloudfront create-invalidation')
      );
      const publish = steps.findIndex((s) =>
        /aws s3 sync|node --import tsx/.test(s.run ?? '')
      );
      expect(publish).toBeGreaterThan(auth);
      expect(invalidate).toBeGreaterThan(publish);
      expect(cleanup).toBeGreaterThan(invalidate);
      const cwd = mkdtempSync(join(tmpdir(), 'site-artifact-'));
      const index = join(cwd, dir, 'index.html');
      const inspect = () =>
        spawnSync('bash', ['-e', '-c', steps[check].run!], {
          cwd,
          env: { PATH: '/usr/bin:/bin' },
        }).status;
      try {
        mkdirSync(join(cwd, dir));
        expect(inspect()).not.toBe(0);
        writeFileSync(index, 'fixture');
        expect(inspect()).toBe(0);
        chmodSync(index, 0o755);
        expect(inspect()).not.toBe(0);
        chmodSync(index, 0o644);
        symlinkSync(index, join(cwd, dir, 'link'));
        expect(inspect()).not.toBe(0);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  }

  test('only PRD retains the API fallback on SSM failure', () => {
    const script = deploy.jobs['build-astro'].steps!.find(
      (s) => s.id === 'api'
    )!.run!;
    for (const TARGET_ENV of ['dev', 'prd']) {
      for (const response of [
        'https://fixture.test/api',
        'denied',
        '',
        'http://fixture.test/api',
        'https://fixture.test/api\nnext=value',
      ]) {
        const result = spawnSync(
          'bash',
          [
            '-e',
            '-c',
            `
          aws() { [[ "$response" != denied ]] || return 1; printf "%s" "$response"; }
          ${script}
        `,
          ],
          { env: { TARGET_ENV, response, GITHUB_OUTPUT: '/dev/null' } }
        );
        expect(result.status === 0).toBe(
          TARGET_ENV === 'prd' || response === 'https://fixture.test/api'
        );
      }
    }
  });

  for (const id of ['build-frontend-admin', 'build-astro']) {
    test(
      id + ' runs DEV build and verification without AWS or OIDC inputs',
      () => {
        const steps = deploy.jobs[id].steps!;
        const auth = steps.findIndex((s) => s.id === 'dev-auth');
        const cleanup = steps.findIndex(
          (s) => s.name === 'Remove DEV job credentials'
        );
        const build = steps.findIndex((s) => s.run?.includes('bun run build'));
        const verify = steps.findIndex((s) =>
          s.run?.match(/bun run (verify:bundle|validate:build)/)
        );
        const upload = steps.findIndex((s) =>
          s.uses?.startsWith('actions/upload-artifact@')
        );
        expect(build).toBeGreaterThan(auth);
        expect(verify).toBeGreaterThan(Math.max(build, cleanup));
        expect(upload).toBeGreaterThan(verify);
        if (id === 'build-frontend-admin') expect(cleanup).toBeLessThan(build);
        else
          expect(steps[build].run).toMatch(
            /python3 -IS [^ ]+dev_oidc_auth\.py --cleanup[\s\S]*unset AWS_PROFILE AWS_SHARED_CREDENTIALS_FILE DEV_AUTH_SCOPE[\s\S]*bun run build/
          );
        for (const index of [build, verify]) {
          expect(steps[index].run).toMatch(
            /unset ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL[\s\S]*bun run/
          );
        }
      }
    );
  }
});

test('real DEV Apply shell uses the same saved-plan rules as CI', () => {
  const infrastructure = deploy.jobs['deploy-infrastructure-dev'];
  const apply = infrastructure.steps!.find(
    (s) => s.name === 'Terraform Apply'
  )!.run!;
  const plan = ciSecure.jobs['terraform-plan-dev'].steps!.find(
    (s) => s.id === 'plan'
  )!.run!;
  // The exit code is kept: a crash of the gate is not one of its two answers.
  expect(plan).toContain(
    'gate=0\npython3 -IS ../../../scripts/ci/check_dev_routine_plan.py --diagnostics < tfplan.json 2>/dev/null || gate=$?\n'
  );
  expect(plan.match(/case "\$gate:\$status" in\n([\s\S]*?)\nesac/)![1]).toBe(
    [
      '  0:0) decision=routine ;;',
      '  1:3) decision=maintenance ;;',
      '  1:4) decision=prohibited ;;',
      '  1:5) decision=indeterminate ;;',
      '  *) echo "DEV decision failed. No summary will be published."; exit 1 ;;',
    ].join('\n')
  );
  expect(apply).toContain('check_dev_routine_plan.py');
  expect(JSON.stringify(infrastructure)).not.toMatch(
    /prepareRoutes|release-kvs-arn/
  );
  const result = spawnSync(
    'python3',
    ['-IS', 'scripts/ci/check_dev_routine_plan.test.py'],
    {
      encoding: 'utf8',
      timeout: 90000,
    }
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toMatch(/Ran [1-9]\d* tests/);
  expect(result.stderr).toContain('OK');
}, 95000);

for (const id of ['build-frontend-admin', 'build-astro']) {
  test(
    id +
      ' keeps the original PRD infrastructure success/skipped rule and step order',
    () => {
      const job = deploy.jobs[id];
      const admin = id === 'build-frontend-admin';
      for (const event of ['push', 'workflow_dispatch']) {
        for (const selected of ['true', 'false']) {
          for (const dev of ['success', 'skipped', 'failure', 'cancelled']) {
            for (const prd of ['success', 'skipped', 'failure', 'cancelled']) {
              const baseAllowed = [dev, prd].every(
                (result) => result === 'success' || result === 'skipped'
              );
              expect(
                gate(job.if!, {
                  ...prodContext,
                  'github.event_name': event,
                  'needs.detect-changes.outputs.deploy-infrastructure':
                    selected,
                  'needs.deploy-infrastructure-dev.result': dev,
                  'needs.deploy-infrastructure-prd.result': prd,
                })
              ).toBe(baseAllowed);
            }
          }
        }
      }
      const enabled = (ctx: Record<string, string>) =>
        job.steps!.filter((s) => !s.if || gate(s.if, ctx));
      const prod = enabled(prodContext);
      expect(prod.map((s) => s.name)).toEqual([
        'Checkout code',
        ...(admin ? [] : ['Allocate public release revision before building']),
        'Configure AWS credentials (OIDC) (PRD)',
        admin ? 'Get Cognito Config from SSM' : 'Get API URL from SSM',
        'Setup Node.js',
        admin
          ? 'Setup Bun + Install Dependencies (admin)'
          : 'Setup Bun + Install Dependencies (public-astro)',
        ...(admin
          ? ['Set CloudFront URL', 'Build', 'Verify build artifact']
          : [
              'Cache public image transformations',
              'Set site URL',
              'Build Astro project',
              'Validate build output',
            ]),
        'Upload build artifact',
      ]);
      expect(
        prod.find((s) => s.id === 'prod-auth')?.with?.['role-session-name']
      ).toBe(
        admin ? 'GitHubActions-FrontendBuild-Admin' : 'GitHubActions-AstroBuild'
      );
      const install = (s: Step) => s.uses?.endsWith('/setup-bun-deps');
      expect(prod.find(install)?.env).toBeUndefined();
      const dev = enabled(devContext);
      expect(dev.filter(install)).toHaveLength(1);
      expect(dev.findIndex(install)).toBeLessThan(
        dev.findIndex((s) => s.id === 'dev-auth')
      );
      expect(dev.find(install)?.env).toEqual({
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: '',
        ACTIONS_ID_TOKEN_REQUEST_URL: '',
      });
    }
  );
}
