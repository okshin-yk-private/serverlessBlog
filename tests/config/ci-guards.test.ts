import { describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

// Issue #694: CI guards for workflow security, Bun pins and scanner exceptions.

const repo = resolve(import.meta.dir, '../..');
const read = (path: string) => readFileSync(join(repo, path), 'utf8');

function fixture(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'blog-ci-guards-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function put(dir: string, path: string, content: string) {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

describe('verify-bun-version.sh', () => {
  const sha = 'a'.repeat(64);
  function bunRepo(
    dir: string,
    {
      workflowVersion = "'1.2.3'",
      codebuildVersion = '1.2.3',
      codebuildSha = sha,
    } = {}
  ) {
    put(
      dir,
      'scripts/ci/verify-bun-version.sh',
      read('scripts/ci/verify-bun-version.sh')
    );
    chmodSync(join(dir, 'scripts/ci/verify-bun-version.sh'), 0o755);
    put(
      dir,
      '.github/actions/setup-bun-deps/action.yml',
      "inputs:\n  bun-version:\n    description: 'Bun'\n    default: '1.2.3'\nruns:\n  steps:\n    - with:\n        bun-version: ${{ inputs.bun-version }}\n"
    );
    put(
      dir,
      '.github/workflows/scan.yml',
      `jobs:\n  a:\n    steps:\n      - with:\n          bun-version: ${workflowVersion}\n`
    );
    put(
      dir,
      'terraform/modules/codebuild/main.tf',
      `locals {\n  bun_version              = "${codebuildVersion}"\n  bun_linux_aarch64_sha256 = "${codebuildSha}"\n}\n`
    );
    return spawnSync(join(dir, 'scripts/ci/verify-bun-version.sh'), [], {
      encoding: 'utf8',
    });
  }

  test('passes when every source matches the setup-bun-deps default', () => {
    fixture((dir) => {
      const result = bunRepo(dir);
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    });
  });

  test('rejects a workflow with its own Bun version', () => {
    fixture((dir) => {
      const result = bunRepo(dir, { workflowVersion: "'1.2.4'" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('declares bun-version 1.2.4');
    });
  });

  test('rejects a CodeBuild Bun version that drifted', () => {
    fixture((dir) => {
      const result = bunRepo(dir, { codebuildVersion: '1.2.0' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('pins Bun 1.2.0');
    });
  });

  test('rejects a malformed CodeBuild checksum', () => {
    fixture((dir) => {
      const result = bunRepo(dir, { codebuildSha: 'not-a-hash' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('64 lowercase hex');
    });
  });
});

describe('verify_security_exceptions.py', () => {
  function exceptionsRepo(
    dir: string,
    { trivy = '', checkov = '', tf = '' },
    args: string[] = []
  ) {
    put(dir, 'terraform/.trivyignore', trivy);
    put(
      dir,
      'terraform/.checkov.yaml',
      `framework:\n  - terraform\nskip-check:\n${checkov}`
    );
    put(dir, 'terraform/main.tf', tf);
    return spawnSync(
      'python3',
      [
        join(repo, 'scripts/ci/verify_security_exceptions.py'),
        '--root',
        dir,
        '--today',
        '2026-09-23',
        ...args,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      }
    );
  }

  const trivyOk =
    '# AVD-AWS-1: x\n# Justification: reason.\n# Review-by: 2027-01-01\nAVD-AWS-1\n';
  const checkovOk =
    '  # CKV_AWS_1: x\n  # Justification: reason.\n  # Review-by: 2027-01-01\n  - CKV_AWS_1\n';

  test('accepts justified exceptions with a future review date', () => {
    fixture((dir) => {
      const result = exceptionsRepo(dir, {
        trivy: trivyOk,
        checkov: checkovOk,
        tf: '#trivy:ignore:AVD-AWS-2 reason here\n#checkov:skip=CKV_AWS_2:reason\n',
      });
      expect(result.stdout).toContain('0 error(s), 0 overdue');
      expect(result.status).toBe(0);
    });
  });

  test('rejects an exception without a justification or review date', () => {
    fixture((dir) => {
      const noJustification = exceptionsRepo(dir, {
        trivy:
          '# AVD-AWS-1: x\n# Note: reason.\n# Review-by: 2027-01-01\nAVD-AWS-1\n',
      });
      expect(noJustification.status).toBe(1);
      expect(noJustification.stdout).toContain(
        "AVD-AWS-1 has no 'Justification:'"
      );
      const noReview = exceptionsRepo(dir, {
        checkov:
          '  # CKV_AWS_1: x\n  # Justification: reason.\n  - CKV_AWS_1\n',
      });
      expect(noReview.status).toBe(1);
      expect(noReview.stdout).toContain("CKV_AWS_1 has no 'Review-by:");
    });
  });

  test('an overdue review warns on PRs and fails nightly', () => {
    fixture((dir) => {
      const overdue = {
        trivy: '# Justification: reason.\n# Review-by: 2026-01-01\nAVD-AWS-1\n',
      };
      const pr = exceptionsRepo(dir, overdue);
      expect(pr.status).toBe(0);
      expect(pr.stdout).toContain(
        '::warning file=terraform/.trivyignore,line=3::'
      );
      expect(exceptionsRepo(dir, overdue, ['--fail-on-expired']).status).toBe(
        1
      );
    });
  });

  test('rejects inline suppressions without a reason', () => {
    fixture((dir) => {
      const trivyInline = exceptionsRepo(dir, {
        tf: '#trivy:ignore:AVD-AWS-2\n',
      });
      expect(trivyInline.status).toBe(1);
      const checkovInline = exceptionsRepo(dir, {
        tf: '  #checkov:skip=CKV_AWS_2\n',
      });
      expect(checkovInline.status).toBe(1);
    });
  });

  test('the repository registers pass', () => {
    const result = spawnSync(
      'python3',
      [join(repo, 'scripts/ci/verify_security_exceptions.py')],
      {
        encoding: 'utf8',
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      }
    );
    expect(result.stdout).toContain(' 0 error(s)');
    expect(result.status).toBe(0);
  });
});

describe('workflow permissions and wiring', () => {
  // The workflow-level permissions block, up to the next top-level key.
  const topLevelPermissions = (workflow: string) =>
    workflow.split(/^permissions:\n/m)[1].split(/^\S/m)[0];

  // Map of job name -> job body for a workflow file.
  function jobs(workflow: string) {
    const body = workflow.split(/^jobs:\n/m)[1];
    const result: Record<string, string> = {};
    for (const chunk of body.split(/^(?= {2}[A-Za-z0-9_-]+:\n)/m)) {
      const name = chunk.match(/^ {2}([A-Za-z0-9_-]+):\n/)?.[1];
      if (name) result[name] = chunk;
    }
    return result;
  }

  test('CI and deploy grant write scopes only to the jobs that need them', () => {
    for (const file of [
      '.github/workflows/ci-secure.yml',
      '.github/workflows/deploy.yml',
      '.github/workflows/security-scan.yml',
      '.github/workflows/nightly.yml',
    ]) {
      const workflow = read(file);
      const top = topLevelPermissions(workflow);
      expect(top).toContain('contents: read');
      expect(top).not.toContain('id-token');
      expect(top).not.toContain('pull-requests: write');
      expect(top).not.toContain('security-events: write');
      for (const [name, job] of Object.entries(jobs(workflow))) {
        if (job.includes('aws-actions/configure-aws-credentials')) {
          expect(`${name}\n${job}`).toMatch(
            /permissions:\n(?: {6}.*\n)*? {6}id-token: write/
          );
        }
      }
    }
    const ci = jobs(read('.github/workflows/ci-secure.yml'));
    expect(ci['setup-labels']).toContain('pull-requests: write');
  });

  test('every workflow checkout sets persist-credentials: false', () => {
    for (const file of [
      '.github/workflows/ci-secure.yml',
      '.github/workflows/deploy.yml',
      '.github/workflows/security-scan.yml',
      '.github/workflows/nightly.yml',
      '.github/workflows/dependabot-auto-merge.yml',
      '.github/workflows/dependency-update-security.yml',
      '.github/workflows/weekly-production-release.yml',
    ]) {
      const workflow = read(file);
      const checkouts = workflow.match(/uses: actions\/checkout@[^\n]+/g) ?? [];
      expect(checkouts.length).toBeGreaterThan(0);
      const persistedFalse =
        workflow.match(/persist-credentials:\s*false/g) ?? [];
      expect(persistedFalse.length).toBe(checkouts.length);
    }
  });

  test('supply-chain cooldown is configured in Dependabot and all bunfig.toml files', () => {
    const dependabot = Bun.YAML.parse(read('.github/dependabot.yml')) as {
      updates: Array<{ cooldown?: { 'default-days'?: number } }>;
    };
    expect(dependabot.updates.length).toBeGreaterThan(0);
    for (const update of dependabot.updates) {
      expect(update.cooldown?.['default-days']).toBeGreaterThanOrEqual(7);
    }
    for (const bunfigPath of [
      'bunfig.toml',
      'frontend/admin/bunfig.toml',
      'frontend/public-astro/bunfig.toml',
      'scripts/deploy/bunfig.toml',
    ]) {
      expect(read(bunfigPath)).toMatch(/minimumReleaseAge\s*=\s*604800/);
    }
  });

  test('deploy.yml fails closed on build failures and gates PRD smoke test on infra deploy', () => {
    const deploy = jobs(read('.github/workflows/deploy.yml'));
    expect(deploy['post-deploy-smoke-prd']).toContain(
      'deploy-infrastructure-prd'
    );
    expect(deploy['deploy-summary']).toContain('restore-lambda-binaries');
    expect(deploy['deploy-summary']).toContain('build-frontend-admin');
    expect(deploy['deploy-summary']).toContain('build-astro');
    expect(deploy['deploy-summary']).toContain(
      'if [ "$result" != "success" ] && { [ "$result" != "skipped" ] || [ "$required" = "true" ]; }; then'
    );
    // Admin S3 sync must not exclude mockServiceWorker.js so --delete cleans up
    // any previously deployed worker once Vite removes it from admin-dist/.
    expect(deploy['deploy-admin-dev']).not.toContain(
      '--exclude "mockServiceWorker.js"'
    );
    expect(deploy['deploy-admin-prd']).not.toContain(
      '--exclude "mockServiceWorker.js"'
    );
  });

  test('setup-bun-deps always runs frozen install even on cache hit', () => {
    const action = read('.github/actions/setup-bun-deps/action.yml');
    expect(action).toContain('run: bun install --frozen-lockfile');
    expect(action).not.toContain("cache-hit != 'true'");
  });

  test('zizmor gates high findings and uploads every finding', () => {
    const job = jobs(read('.github/workflows/security-scan.yml')).zizmor;
    expect(job).toMatch(/ZIZMOR_VERSION: '\d+\.\d+\.\d+'/);
    expect(job).toContain('--format sarif --no-exit-codes');
    expect(job).toContain('category: zizmor');
    expect(job).toContain('zizmor --min-severity high');
    expect(job).toContain('persist-credentials: false');
  });

  test('CI checks the pins and exceptions, nightly fails on overdue reviews', () => {
    const guard = jobs(read('.github/workflows/ci-secure.yml'))[
      'verify-config-guards'
    ];
    expect(guard).toContain('scripts/ci/verify-bun-version.sh --online');
    expect(guard).toContain('python3 scripts/ci/verify_security_exceptions.py');
    expect(read('.github/workflows/nightly.yml')).toContain(
      'python3 scripts/ci/verify_security_exceptions.py --fail-on-expired'
    );
  });

  // Issue #718: the terraform provider cache no longer accumulates old
  // provider versions via restore-keys, and Lambda binaries are restored
  // from (or built and saved to) a single exact-match cache instead of a
  // 19-way matrix, with the function list read from go-functions/Makefile
  // rather than duplicated in each workflow.
  describe('terraform provider cache and Lambda build (issue #718)', () => {
    test('the shared setup-terraform-cached action has no restore-keys', () => {
      const action = read('.github/actions/setup-terraform-cached/action.yml');
      expect(action).toContain(
        "key: terraform-providers-${{ runner.os }}-${{ hashFiles('terraform/**/.terraform.lock.hcl') }}"
      );
      expect(action).not.toContain('restore-keys');
    });

    test('deploy.yml delegates DEV/PRD Terraform setup to the shared cached action', () => {
      const deploy = jobs(read('.github/workflows/deploy.yml'));
      for (const name of [
        'deploy-infrastructure-dev',
        'deploy-infrastructure-prd',
      ]) {
        const job = deploy[name];
        expect(job).toContain('uses: $/.github/actions/setup-terraform-cached');
        expect(job).not.toContain('uses: hashicorp/setup-terraform@');
        expect(job).not.toContain('restore-keys');
      }
    });

    // Binaries depend on the Go toolchain (go.mod) and the build flags
    // (Makefile), not only on sources: a Go security patch or a flag change
    // must never reuse stale binaries from the cache.
    const LAMBDA_CACHE_KEY =
      "key: lambda-all-${{ runner.os }}-${{ hashFiles('go-functions/**/*.go', 'go-functions/go.sum', 'go-functions/go.mod', 'go-functions/Makefile') }}";

    test('every Lambda cache restore/save uses the toolchain- and flag-aware key', () => {
      for (const file of [
        '.github/workflows/ci-secure.yml',
        '.github/workflows/deploy.yml',
      ]) {
        const keys = read(file).match(/key: lambda-all-.*$/gm) ?? [];
        expect(keys.length).toBe(2);
        for (const key of keys) expect(key).toBe(LAMBDA_CACHE_KEY);
      }
    });

    test('only Lambda builds share the cross-compile cache between CI and Deploy', () => {
      const key =
        "key: lambda-go-linux-arm64-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('go-functions/go.mod', 'go-functions/go.sum', 'go-functions/Makefile') }}";
      for (const [file, job] of [
        ['ci-secure', 'terraform-build-lambdas'],
        ['deploy', 'restore-lambda-binaries'],
      ]) {
        const source = read('.github/workflows/' + file + '.yml');
        const build = jobs(source)[job];
        expect(source.match(/key: lambda-go-.*$/gm)).toEqual([key]);
        expect(build).toContain(key);
        expect(build).toContain('cache: false');
        expect(build).not.toContain('cache-dependency-path:');
        expect(build).toContain('path: ${{ runner.temp }}/lambda-go');
        expect(build).toContain('GOCACHE: ${{ runner.temp }}/lambda-go/build');
        expect(build).toContain('GOMODCACHE: ${{ runner.temp }}/lambda-go/mod');
      }
      expect(read('.github/workflows/security-scan.yml')).not.toContain(
        'lambda-go-'
      );
    });

    test('ci-secure.yml builds Lambda binaries in a single job with an exact-match cache, not a matrix', () => {
      const ci = jobs(read('.github/workflows/ci-secure.yml'));
      const build = ci['terraform-build-lambdas'];
      expect(build).toBeDefined();
      expect(build).not.toContain('strategy:');
      expect(build).not.toContain('matrix:');
      expect(build).not.toContain('restore-keys:');
      expect(build).toContain(LAMBDA_CACHE_KEY);
      expect(build).toContain('make -C go-functions build');
      expect(build).toContain('make -s -C go-functions print-functions');
      // The separate merge job is gone; terraform-build-lambdas alone
      // produces the lambda-binaries artifact plan jobs consume.
      expect(ci['terraform-merge-artifacts']).toBeUndefined();
    });

    test('deploy.yml restores or builds Lambda binaries in a single job, not a matrix', () => {
      const deploy = jobs(read('.github/workflows/deploy.yml'));
      const job = deploy['restore-lambda-binaries'];
      expect(job).toBeDefined();
      expect(job).not.toContain('strategy:');
      expect(job).not.toContain('matrix:');
      expect(job).not.toContain('restore-keys:');
      expect(job).toContain('make -C go-functions build');
      expect(job).toContain('make -s -C go-functions print-functions');
      expect(deploy['build-lambdas']).toBeUndefined();
      expect(deploy['merge-lambda-artifacts']).toBeUndefined();
    });

    test('no workflow hardcodes the Lambda function list; go-functions/Makefile is the single source', () => {
      for (const file of [
        '.github/workflows/ci-secure.yml',
        '.github/workflows/deploy.yml',
      ]) {
        const workflow = read(file);
        expect(workflow).not.toContain('posts-create posts-get');
        expect(workflow).not.toMatch(/function:\s*posts-create/);
      }
    });

    test('ci-success still fail-closed gates the Lambda build job', () => {
      const ciSuccess = jobs(read('.github/workflows/ci-secure.yml'))[
        'ci-success'
      ];
      expect(ciSuccess).toContain('- terraform-build-lambdas');
      expect(ciSuccess).not.toContain('terraform-merge-artifacts');
      expect(ciSuccess).toContain(
        '"Terraform Build Lambdas" "${{ needs.terraform-build-lambdas.result }}"'
      );
    });

    test('Lambda builds warm shared dependencies first, then overlap and propagate failures', () => {
      fixture((dir) => {
        put(dir, 'Makefile', read('go-functions/Makefile'));
        put(dir, '.golangci-version', read('go-functions/.golangci-version'));
        // The other two compilers must overlap, but only after the first succeeds.
        put(
          dir,
          'go',
          `#!/bin/sh
set -eu
while [ "$1" != "-o" ]; do shift; done
if [ "$3" = "$FAIL_PACKAGE" ]; then exit 42; fi
if [ "$3" = "./cmd/posts/create" ]; then
  echo "$3" > "$2"
  exit 0
fi
test -s bin/posts-create/bootstrap
touch "$2.started"
for i in $(seq 1 100); do
  if [ -e bin/posts-get/bootstrap.started ] && [ -e bin/posts-list/bootstrap.started ]; then
    echo "$3" > "$2"
    exit 0
  fi
  sleep 0.02
done
exit 1
`
        );
        chmodSync(join(dir, 'go'), 0o755);
        const run = (target: string, failPackage = '') =>
          spawnSync(
            'make',
            [
              target,
              'FUNCTIONS=posts/create posts/get posts/list',
              'FUNC=posts/get',
            ],
            {
              cwd: dir,
              encoding: 'utf8',
              env: {
                ...process.env,
                PATH: dir + ':' + process.env.PATH,
                FAIL_PACKAGE: failPackage,
              },
            }
          );
        const failedFirst = run('build', './cmd/posts/create');
        expect(failedFirst.status).not.toBe(0);
        expect(failedFirst.stdout).not.toContain('Building posts/get');
        expect(failedFirst.stdout).not.toContain('Building posts/list');
        const build = run('build');
        expect(build.status, build.stderr).toBe(0);
        for (const name of ['create', 'get', 'list']) {
          expect(
            readFileSync(
              join(dir, 'bin/posts-' + name + '/bootstrap'),
              'utf8'
            ).trim()
          ).toBe('./cmd/posts/' + name);
        }
        rmSync(join(dir, 'bin/posts-get/bootstrap'));
        for (const target of ['build', 'build-one']) {
          const failed = run(target, './cmd/posts/get');
          expect(failed.status).not.toBe(0);
          expect(failed.stdout).not.toContain('Build complete!');
          expect(existsSync(join(dir, 'bin/posts-get/bootstrap'))).toBe(false);
        }
      });
    });

    test('go-functions/Makefile print-functions is the single source of the function list', () => {
      const result = spawnSync(
        'make',
        ['-s', '-C', 'go-functions', 'print-functions'],
        { cwd: repo, encoding: 'utf8' }
      );
      expect(result.status).toBe(0);
      const functions = result.stdout.trim().split('\n');
      // Every listed Lambda must have a real cmd/<group>/<name> entrypoint,
      // so the list the workflows verify cannot drift from the sources.
      // The auth Lambdas were removed in #732 and must not come back here.
      expect(functions.length).toBeGreaterThan(0);
      for (const name of functions) {
        const [group, ...rest] = name.split('-');
        expect(
          existsSync(
            join(repo, 'go-functions/cmd', group, rest.join('-'), 'main.go')
          )
        ).toBe(true);
      }
      expect(functions.some((name) => name.startsWith('auth-'))).toBe(false);
      expect(new Set(functions).size).toBe(functions.length);
    });
  });
});
