import { afterEach, describe, expect, test } from 'bun:test';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const detector = resolve('scripts/ci/detect-changes.sh');
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'blog-changes-'));
  directories.push(cwd);
  function git(...args: string[]) {
    const result = spawnSync(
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
      { cwd, encoding: 'utf8' }
    );
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }
  function write(path: string, content = 'fixture') {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }
  function commit() {
    git('add', '.');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  git('init', '-q');
  write('README.md');
  const base = commit();
  function detect(
    mode = 'deploy',
    before = base,
    head = git('rev-parse', 'HEAD')
  ) {
    return spawnSync('bash', [detector, mode, before, head], {
      cwd,
      encoding: 'utf8',
    });
  }
  return { cwd, git, write, commit, base, detect };
}

function flags(result: ReturnType<typeof spawnSync>) {
  expect(result.status).toBe(0);
  return Object.fromEntries(
    result.stdout
      .toString()
      .trim()
      .split('\n')
      .map((line) => line.split('='))
  );
}

describe('complete push and PR component detection', () => {
  test('retains an earlier public change when the final push commit is docs only', () => {
    const repo = fixture();
    repo.write('frontend/public-astro/src/pages/index.astro');
    repo.commit();
    repo.write('README.md', 'later docs');
    repo.commit();
    expect(flags(repo.detect())).toEqual({
      astro: 'true',
      admin: 'false',
      infrastructure: 'false',
      'deploy-scripts': 'false',
    });
  });

  for (const [path, astro, admin, infrastructure] of [
    ['frontend/admin/src/App.tsx', 'false', 'true', 'false'],
    ['.github/actions/cache-astro-images/action.yml', 'true', 'false', 'false'],
    ['frontend/public-astro/src/styles/global.css', 'true', 'false', 'false'],
    ['frontend/shared-ui/src/styles/post-content.css', 'true', 'true', 'false'],
    ['package.json', 'true', 'true', 'false'],
    ['bun.lock', 'true', 'true', 'false'],
    ['go-functions/main.go', 'false', 'false', 'true'],
    ['terraform/main.tf', 'false', 'false', 'true'],
    ['README.md', 'false', 'false', 'false'],
  ]) {
    test(`deploy selects dependencies of ${path}`, () => {
      const repo = fixture();
      repo.write(path, 'change');
      repo.commit();
      expect(flags(repo.detect())).toMatchObject({
        astro,
        admin,
        infrastructure,
      });
    });
  }

  test('deploy scripts rebuild the public deployment and select their tests', () => {
    const repo = fixture();
    repo.write('scripts/deploy/deploy.ts');
    repo.commit();
    expect(flags(repo.detect())).toMatchObject({
      astro: 'true',
      admin: 'false',
      'deploy-scripts': 'true',
    });
  });

  test('renaming public source into admin selects both removed and added paths', () => {
    const repo = fixture();
    repo.write('frontend/public-astro/old.ts');
    const before = repo.commit();
    mkdirSync(join(repo.cwd, 'frontend/admin'), { recursive: true });
    renameSync(
      join(repo.cwd, 'frontend/public-astro/old.ts'),
      join(repo.cwd, 'frontend/admin/new.ts')
    );
    repo.commit();
    expect(flags(repo.detect('deploy', before))).toMatchObject({
      astro: 'true',
      admin: 'true',
    });
  });

  test('deleted paths with whitespace are preserved', () => {
    const repo = fixture();
    repo.write('frontend/public-astro/line\nbreak file.astro');
    const before = repo.commit();
    repo.git('rm', 'frontend/public-astro/line\nbreak file.astro');
    repo.commit();
    expect(flags(repo.detect('deploy', before))).toMatchObject({
      astro: 'true',
      admin: 'false',
    });
  });

  test('zero before SHA treats every tracked file as added', () => {
    const repo = fixture();
    repo.write('frontend/shared-ui/style.css');
    repo.commit();
    expect(flags(repo.detect('deploy', '0'.repeat(40)))).toMatchObject({
      astro: 'true',
      admin: 'true',
    });
  });

  test('unavailable base or head fails without publishing false flags', () => {
    const repo = fixture();
    for (const result of [
      repo.detect('deploy', 'f'.repeat(40)),
      repo.detect('ci', repo.base, 'f'.repeat(40)),
    ]) {
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe('');
    }
  });

  test('PR uses the merge base, excluding changes only on the target branch', () => {
    const repo = fixture();
    repo.git('checkout', '-qb', 'topic');
    repo.write('frontend/public-astro/index.astro');
    const head = repo.commit();
    repo.git('checkout', '-qb', 'target', repo.base);
    repo.write('frontend/admin/App.tsx');
    const target = repo.commit();
    expect(flags(repo.detect('ci', target, head))).toMatchObject({
      astro: 'true',
      admin: 'false',
    });
  });

  for (const [path, astro, admin] of [
    ['tests/e2e/specs/editorial.spec.ts', 'true', 'false'],
    ['tests/e2e/specs/admin-auth.spec.ts', 'false', 'true'],
    ['playwright.config.ts', 'true', 'false'],
    ['playwright.admin.config.ts', 'false', 'true'],
    ['tests/e2e/fixtures/index.ts', 'true', 'true'],
    ['tests/e2e/pages/HomePage.ts', 'true', 'true'],
    ['tests/e2e/pages/AdminLoginPage.ts', 'true', 'true'],
    ['tests/e2e/global-setup.ts', 'true', 'true'],
    ['.github/actions/setup-bun-deps/action.yml', 'true', 'true'],
    ['.github/actions/cache-astro-images/action.yml', 'true', 'false'],
    ['.github/workflows/ci-secure.yml', 'true', 'true'],
  ]) {
    test(`CI selects consumers of ${path}`, () => {
      const repo = fixture();
      repo.write(path);
      repo.commit();
      expect(flags(repo.detect('ci'))).toMatchObject({ astro, admin });
    });
  }

  // dev-routine requires the strict DEV plan. deploy-trigger only says that the
  // push starts Deploy, which can carry infrastructure from an earlier push.
  for (const [path, required, trigger] of [
    ['go-functions/go.mod', 'true', 'true'],
    ['go-functions/go.sum', 'true', 'true'],
    ['go-functions/cmd/posts/create/main.go', 'true', 'true'],
    ['go-functions/Makefile', 'true', 'true'],
    ['terraform/environments/dev/main.tf', 'true', 'true'],
    ['.terraform-version', 'true', 'false'],
    ['scripts/configure_passkey_mfa.py', 'true', 'true'],
    ['scripts/deploy_passkey_infrastructure.sh', 'true', 'true'],
    ['scripts/rotate_dev_access.py', 'true', 'true'],
    ['scripts/ci/check_dev_routine_plan.py', 'true', 'true'],
    ['scripts/ci/dev_oidc_auth.py', 'true', 'true'],
    ['scripts/ci/dev_plan_review.py', 'true', 'false'],
    ['scripts/ci/detect-changes.sh', 'true', 'true'],
    ['.github/workflows/ci-secure.yml', 'true', 'false'],
    ['.github/workflows/deploy.yml', 'true', 'true'],
    ['.github/workflows/security-scan.yml', 'false', 'false'],
    ['frontend/admin/App.tsx', 'false', 'true'],
    ['frontend/public-astro/index.astro', 'false', 'true'],
    ['tests/config/a.test.ts', 'false', 'true'],
    ['docs/deployment.md', 'false', 'false'],
  ]) {
    test(`DEV routine detection for ${path}`, () => {
      const repo = fixture();
      repo.write(path);
      repo.commit();
      expect(flags(repo.detect('ci'))).toMatchObject({
        'dev-routine': required,
        'deploy-trigger': trigger,
      });
      const deploy = flags(repo.detect('deploy'));
      expect(deploy).not.toHaveProperty('dev-routine');
      expect(deploy).not.toHaveProperty('deploy-trigger');
    });
  }

  test('deploy-trigger covers exactly the push paths of deploy.yml', () => {
    const paths = (
      Bun.YAML.parse(readFileSync('.github/workflows/deploy.yml', 'utf8')) as {
        on: { push: { paths: string[] } };
      }
    ).on.push.paths;
    const source = readFileSync(detector, 'utf8')
      .split('# The push paths of deploy.yml')[1]
      .split('case "$CHANGED_PATH" in\n')[1]
      .split(')')[0];
    const patterns = source
      .split('|')
      .map((path) => path.replace(/[\\\s]/g, ''))
      .map((path) => path.replace(/\/\*$/, '/**'));
    expect(patterns.sort()).toEqual([...paths].sort());
  });

  for (const [path, go, terraform] of [
    ['go-functions/cmd/auth/login/main.go', 'true', 'false'],
    ['go-functions/internal/clients/clients.go', 'true', 'false'],
    ['terraform/environments/dev/main.tf', 'false', 'true'],
    ['terraform/modules/api/main.tf', 'false', 'true'],
    ['.terraform-version', 'false', 'true'],
  ]) {
    test(`CI selects go/terraform independently for ${path}`, () => {
      const repo = fixture();
      repo.write(path);
      repo.commit();
      expect(flags(repo.detect('ci'))).toMatchObject({ go, terraform });
    });
  }

  for (const path of [
    '.github/workflows/ci-secure.yml',
    '.github/actions/setup-bun-deps/action.yml',
    '.github/actions/setup-terraform-cached/action.yml',
    'scripts/ci/detect-changes.sh',
  ]) {
    test(`CI fails closed toward go and terraform for ${path}`, () => {
      const repo = fixture();
      repo.write(path);
      repo.commit();
      expect(flags(repo.detect('ci'))).toMatchObject({
        go: 'true',
        terraform: 'true',
      });
    });
  }

  test.each([
    'scripts/ci/dev_oidc_auth.py',
    'scripts/ci/check_dev_routine_plan.py',
  ])('%s alone selects PR/queue validation without auto-apply', (path) => {
    const repo = fixture();
    repo.write(path);
    repo.commit();
    expect(flags(repo.detect('ci'))).toMatchObject({
      go: 'true',
      terraform: 'true',
      admin: 'true',
      astro: 'true',
    });
    expect(flags(repo.detect())).toEqual({
      infrastructure: 'false',
      admin: 'false',
      astro: 'false',
      'deploy-scripts': 'false',
    });
  });

  test('deploy mode output is unchanged: no go/terraform keys', () => {
    const repo = fixture();
    repo.write('go-functions/main.go');
    repo.commit();
    const result = repo.detect('deploy');
    expect(result.status).toBe(0);
    expect(flags(result)).toEqual({
      astro: 'false',
      admin: 'false',
      infrastructure: 'true',
      'deploy-scripts': 'false',
    });
  });
});

const baseSelector = resolve('scripts/ci/deploy-base.sh');
const EMPTY_BASE = '0'.repeat(40);

describe('deploy base selection (#740)', () => {
  function select(cwd: string, head: string, lastSuccess: string) {
    return spawnSync('bash', [baseSelector, head, lastSuccess], {
      cwd,
      encoding: 'utf8',
    });
  }

  test('diffs from the last successful deploy, not the previous push', () => {
    const repo = fixture();
    repo.write('scripts/deploy/deploy.ts');
    const deployed = repo.base;
    const cancelled = repo.commit();
    repo.write('go-functions/main.go');
    const head = repo.commit();
    const result = select(repo.cwd, head, deployed);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(deployed);
    // The cancelled push's scripts/deploy change is still selected.
    expect(flags(repo.detect('deploy', result.stdout.trim(), head))).toEqual({
      astro: 'true',
      admin: 'false',
      infrastructure: 'true',
      'deploy-scripts': 'true',
    });
    expect(cancelled).not.toBe(deployed);
  });

  test('deploys everything without a usable successful deploy', () => {
    const repo = fixture();
    repo.write('README.md', 'next');
    const head = repo.commit();
    for (const lastSuccess of ['', 'f'.repeat(40)]) {
      const result = select(repo.cwd, head, lastSuccess);
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(EMPTY_BASE);
    }
    // Diverged history (for example a rewritten branch) is not a safe base.
    repo.git('checkout', '-qb', 'other', repo.base);
    repo.write('README.md', 'diverged');
    const diverged = repo.commit();
    expect(select(repo.cwd, head, diverged).stdout.trim()).toBe(EMPTY_BASE);
  });

  test('refuses to deploy a commit older than the last successful deploy', () => {
    const repo = fixture();
    repo.write('README.md', 'next');
    const newer = repo.commit();
    const result = select(repo.cwd, repo.base, newer);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('older than');
  });

  test('the same commit selects no work', () => {
    const repo = fixture();
    const result = select(repo.cwd, repo.base, repo.base);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(repo.base);
  });
});

describe('infrastructure left undeployed by an earlier push', () => {
  const steps = (
    Bun.YAML.parse(readFileSync('.github/workflows/ci-secure.yml', 'utf8')) as {
      jobs: Record<
        string,
        {
          permissions: Record<string, string>;
          steps: { id?: string; run?: string; env?: Record<string, string> }[];
        }
      >;
    }
  ).jobs['setup-labels'];
  const pending = steps.steps.find((step) => step.id === 'pending')!;

  function run(
    repo: ReturnType<typeof fixture>,
    gh: string,
    replaced: Record<string, string> = {}
  ) {
    for (const script of ['deploy-base.sh', 'detect-changes.sh'])
      repo.write(
        `scripts/ci/${script}`,
        replaced[script] ?? readFileSync(`scripts/ci/${script}`, 'utf8')
      );
    const output = join(repo.cwd, 'output');
    writeFileSync(output, '');
    const result = spawnSync(
      'bash',
      ['-e', '-c', `gh() { ${gh}; }\n${pending.run}`],
      {
        cwd: repo.cwd,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          GITHUB_REPOSITORY: 'fixture/repo',
          GITHUB_SHA: repo.git('rev-parse', 'HEAD'),
          GITHUB_OUTPUT: output,
        },
      }
    );
    expect(result.stdout + result.stderr).not.toContain('PRIVATE');
    return [result.status, readFileSync(output, 'utf8')];
  }

  test('a site change after a failed infrastructure deploy requires the plan', () => {
    const repo = fixture();
    repo.write('terraform/main.tf');
    const failed = repo.commit();
    repo.write('frontend/admin/App.tsx');
    repo.commit();
    // This PR alone does not select the DEV plan.
    expect(flags(repo.detect('ci', failed))).toMatchObject({
      'dev-routine': 'false',
      'deploy-trigger': 'true',
    });
    const required = [0, 'infrastructure=true\n'];
    expect(run(repo, `echo ${repo.base}`)).toEqual(required);
    // The infrastructure was deployed, so only the site is left.
    expect(run(repo, `echo ${failed}`)).toEqual([0, 'infrastructure=false\n']);
    // No, unreadable or unusable history is never read as "nothing pending".
    for (const gh of [
      'return 0',
      'echo PRIVATE >&2; return 1',
      `echo ${failed}; return 1`,
      'echo PRIVATE',
      `echo ${'f'.repeat(40)}`,
    ]) {
      expect(run(repo, gh), gh).toEqual(required);
    }
  });

  test('an incomplete or failed comparison stops instead of reporting nothing', () => {
    const repo = fixture();
    repo.write('frontend/admin/App.tsx');
    repo.commit();
    const gh = `echo ${repo.base}`;
    const flag = 'echo infrastructure=false';
    expect(run(repo, gh, { 'detect-changes.sh': flag })).toEqual([
      0,
      'infrastructure=false\n',
    ]);
    for (const body of [
      'exit 0',
      'echo admin=true',
      'echo infrastructure=',
      'echo infrastructure=False',
      'echo "infrastructure=false "',
      `${flag}; ${flag}`,
      `echo infrastructure=true; ${flag}`,
      ...[1, 2, 126, 137].map((code) => `${flag}; exit ${code}`),
    ]) {
      const [status, output] = run(repo, gh, { 'detect-changes.sh': body });
      expect(status, body).not.toBe(0);
      expect(output, body).toBe('');
    }
    for (const body of ['exit 0', 'echo unknown', 'exit 1', 'exit 137']) {
      const [status, output] = run(repo, gh, { 'deploy-base.sh': body });
      expect(status, body).not.toBe(0);
      expect(output, body).toBe('');
    }
  }, 30000);

  test('uses the same history as Deploy without a new token permission', () => {
    expect(pending.run).toContain(
      'actions/workflows/deploy.yml/runs?branch=develop&event=push&status=success&per_page=1'
    );
    expect(pending.run).toContain(
      'bash scripts/ci/deploy-base.sh "$GITHUB_SHA" "$LAST_SUCCESS"'
    );
    expect(pending.env).toEqual({ GH_TOKEN: '${{ github.token }}' });
    expect(steps.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'write',
    });
  });
});

describe('workflow wiring', () => {
  const deploy = readFileSync('.github/workflows/deploy.yml', 'utf8');
  const detectionJob = deploy.slice(
    deploy.indexOf('  detect-changes:'),
    deploy.indexOf('  restore-lambda-binaries:')
  );
  // Runs the `Detect changed paths` script with only the given variables, so a
  // GITHUB_REF from the surrounding CI run cannot leak into the fixture.
  function runDetection(env: Record<string, string>, mapping = false) {
    const directory = mkdtempSync(join(tmpdir(), 'blog-dispatch-'));
    directories.push(directory);
    const output = join(directory, mapping ? 'environment output' : 'output');
    writeFileSync(output, '');
    const script = mapping
      ? (
          Bun.YAML.parse(deploy) as {
            jobs: Record<string, { steps: { id: string; run: string }[] }>;
          }
        ).jobs['detect-changes'].steps.find((s) => s.id === 'env')!.run
      : detectionJob
          .split('        id: changes\n        run: |\n')[1]
          .split('        env:')[0];
    const result = spawnSync(
      'bash',
      ['-e', '-c', 'gh() { exit 89; }\n' + script],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          GITHUB_OUTPUT: output,
          ...env,
        },
      }
    );
    return {
      status: result.status,
      stderr: result.stderr,
      output: readFileSync(output, 'utf8'),
    };
  }
  test('deployment diffs from the last successful deploy with full history', () => {
    expect(detectionJob).toContain('fetch-depth: 0');
    expect(detectionJob).not.toContain('github.event.before');
    expect(detectionJob).toContain('AFTER_SHA: ${{ github.sha }}');
    expect(detectionJob).toContain('actions: read');
    expect(detectionJob).toContain(
      'actions/workflows/deploy.yml/runs?branch=${BRANCH}&event=push&status=success&per_page=1'
    );
    expect(detectionJob).toContain(
      'BASE_SHA=$(bash scripts/ci/deploy-base.sh "$AFTER_SHA" "$LAST_SUCCESS")'
    );
    expect(detectionJob).toContain(
      'bash scripts/ci/detect-changes.sh deploy "$BASE_SHA" "$AFTER_SHA"'
    );
    // Dispatch inputs reach the shell as environment variables, never through
    // template expansion inside `run:` (#694, zizmor template-injection).
    expect(detectionJob).toContain('EVENT_NAME: ${{ github.event_name }}');
    expect(detectionJob).toContain(
      'COMPONENTS: ${{ github.event.inputs.components }}'
    );
    expect(detectionJob.split('        env:')[0]).not.toContain(
      '${{ github.event.inputs.'
    );
    expect(detectionJob).not.toContain('HEAD~1');
    for (const path of [
      'frontend/**',
      'package.json',
      'bun.lock',
      'scripts/deploy/**',
      'scripts/ci/detect-changes.sh',
      'scripts/ci/deploy-base.sh',
      'scripts/ci/dev_e2e_auth.py',
      'scripts/ci/dev_oidc_auth.py',
      'scripts/ci/check_dev_routine_plan.py',
    ]) {
      expect(deploy.split('  workflow_dispatch:')[0]).toContain(`- '${path}'`);
    }
  });

  for (const [component, expected] of [
    ['all', 'infrastructure=true\nfrontend=true\nastro=true\n'],
    ['infrastructure', 'infrastructure=true\nfrontend=false\nastro=false\n'],
    ['frontend', 'infrastructure=false\nfrontend=true\nastro=false\n'],
    ['astro', 'infrastructure=false\nfrontend=false\nastro=true\n'],
  ]) {
    test(`manual dispatch preserves ${component} selection`, () => {
      const result = runDetection({
        EVENT_NAME: 'workflow_dispatch',
        INPUT_ENVIRONMENT: 'dev',
        GITHUB_REF: 'refs/heads/develop',
        COMPONENTS: component,
      });
      expect(result.status).toBe(0);
      expect(result.output).toBe(expected);
    });
  }

  // DEV E2E は develop 限定の dev-e2e 環境で動く。別 ref の手動 DEV 実行は
  // Apply や配信に入る前 (detect-changes) に止める (docs/dev-e2e-iam.md)。
  for (const ref of [
    'refs/heads/feature/x',
    'refs/heads/main',
    'refs/heads/develop-x',
    'refs/tags/v1.0.0',
    'refs/pull/1/merge',
    '',
  ]) {
    for (const component of ['all', 'infrastructure', 'frontend', 'astro']) {
      test(`manual DEV dispatch of ${component} from '${ref}' is rejected before any deploy`, () => {
        const result = runDetection({
          EVENT_NAME: 'workflow_dispatch',
          INPUT_ENVIRONMENT: 'dev',
          GITHUB_REF: ref,
          COMPONENTS: component,
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(
          'DEV workflow_dispatch requires refs/heads/develop'
        );
        expect(result.output).toBe('');
      });
    }
  }

  test('reject unknown inputs, events and unsupported rotation before any output', () => {
    const manual = {
      EVENT_NAME: 'workflow_dispatch',
      INPUT_ENVIRONMENT: 'dev',
      GITHUB_REF: 'refs/heads/develop',
      COMPONENTS: 'all',
    };
    for (const override of [
      ...['', 'unknown', 'frontend\n', 'ALL'].map((COMPONENTS) => ({
        COMPONENTS,
      })),
      ...['', 'dev\n', 'prod'].map((INPUT_ENVIRONMENT) => ({
        INPUT_ENVIRONMENT,
      })),
      ...['true', 'true\n', '1'].map((ROTATE_DEV_ACCESS) => ({
        ROTATE_DEV_ACCESS,
      })),
      ...[
        'pull_request_target',
        'workflow_run',
        'merge_group',
        'pull_request',
      ].map((EVENT_NAME) => ({ EVENT_NAME })),
      { EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/develop' },
    ]) {
      const result = runDetection({ ...manual, ...override });
      expect(result.status).toBe(1);
      expect(result.output).toBe('');
    }
  });
  test('infra and site environments are mapped separately from target-env', () => {
    expect(detectionJob).toContain(
      'site-github-env: ${{ steps.env.outputs.site-github-env }}'
    );
    for (const EVENT_NAME of ['push', 'workflow_dispatch']) {
      for (const [ref, target, environment, site] of [
        ['develop', 'dev', 'dev-apply', 'dev-site'],
        ['main', 'prd', 'prod', 'prod'],
      ]) {
        const env = {
          EVENT_NAME,
          GITHUB_REF: 'refs/heads/' + ref,
          INPUT_ENVIRONMENT: target,
        };
        expect(runDetection(env, true)).toMatchObject({
          status: 0,
          output: `target-env=${target}\ngithub-env=${environment}\nsite-github-env=${site}\n`,
        });
        for (const override of [
          { GITHUB_REF: 'refs/tags/' + ref },
          { EVENT_NAME: 'workflow_run' },
          ...(EVENT_NAME === 'workflow_dispatch'
            ? [{ INPUT_ENVIRONMENT: target === 'dev' ? 'prd' : 'dev' }]
            : []),
        ]) {
          expect(runDetection({ ...env, ...override }, true)).toMatchObject({
            status: 1,
            output: '',
          });
        }
      }
    }
  });

  test('an empty dispatch environment is treated as DEV, not as PRD', () => {
    const result = runDetection({
      EVENT_NAME: 'workflow_dispatch',
      INPUT_ENVIRONMENT: '',
      GITHUB_REF: 'refs/heads/feature/x',
      COMPONENTS: 'all',
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toBe('');
  });

  test('PRD dispatch keeps its own main-only check in the environment step', () => {
    const result = runDetection({
      EVENT_NAME: 'workflow_dispatch',
      INPUT_ENVIRONMENT: 'prd',
      GITHUB_REF: 'refs/heads/main',
      COMPONENTS: 'all',
    });
    expect(result.status).toBe(0);
    expect(result.output).toBe(
      'infrastructure=true\nfrontend=true\nastro=true\n'
    );
    const envStep = detectionJob.split('        id: env\n')[1];
    expect(envStep).toContain(
      'if [ "$TARGET_ENV" == "prd" ] && [ "$GITHUB_REF" != "refs/heads/main" ]; then'
    );
  });

  test('the DEV ref guard runs first and reads the dispatch input via env', () => {
    const script = detectionJob
      .split('        id: changes\n        run: |\n')[1]
      .split('        env:')[0];
    const guard = script.indexOf(
      'if [ "$EVENT_NAME" == "workflow_dispatch" ] && [ "$INPUT_ENVIRONMENT" != "prd" ] && [ "$GITHUB_REF" != "refs/heads/develop" ]; then'
    );
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(guard).toBeLessThan(script.indexOf('ROTATE_DEV_ACCESS'));
    expect(guard).toBeLessThan(script.indexOf('GITHUB_OUTPUT'));
    expect(detectionJob).toContain(
      'INPUT_ENVIRONMENT: ${{ inputs.environment }}'
    );
  });
});

describe('deploy summary accurately reports detection failures', () => {
  const deploy = readFileSync('.github/workflows/deploy.yml', 'utf8');
  const summary = deploy.split('  deploy-summary:')[1];
  const envBlock = summary
    .split('        env:\n')[1]
    .split('        run: |\n')[0];
  const script = summary.split('        run: |\n')[1];
  function runSummary(overrides: Record<string, string>) {
    const env: Record<string, string> = {};
    for (const line of envBlock.split('\n')) {
      const match = line.match(/^\s+([A-Z0-9_]+):\s*(.+)$/);
      if (!match) continue;
      const [, key, raw] = match;
      env[key] = raw.replace(
        /\$\{\{\s*(.*?)\s*\}\}/g,
        (_, expression: string) => {
          if (expression in overrides) return overrides[expression];
          return expression.endsWith('.result') ? 'skipped' : 'fixture';
        }
      );
    }
    return spawnSync('bash', ['-e', '-c', script], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
  }

  for (const result of ['failure', 'cancelled', 'skipped', 'success']) {
    test(`detection ${result}`, () => {
      const execution = runSummary({ 'needs.detect-changes.result': result });
      expect(execution.status).toBe(result === 'success' ? 0 : 1);
    });
  }

  for (const job of [
    'restore-lambda-binaries',
    'build-frontend-admin',
    'build-astro',
    'deploy-infrastructure-prd',
  ]) {
    for (const badResult of ['failure', 'cancelled']) {
      test(`${job} ${badResult} fails deploy-summary`, () => {
        const execution = runSummary({
          'needs.detect-changes.result': 'success',
          [`needs.${job}.result`]: badResult,
        });
        expect(execution.status).toBe(1);
      });
    }
  }

  test('skipped required DEV deploy or E2E job fails deploy-summary', () => {
    expect(
      runSummary({
        'needs.detect-changes.result': 'success',
        'needs.detect-changes.outputs.target-env': 'dev',
        'needs.detect-changes.outputs.deploy-astro': 'true',
        'needs.build-astro.result': 'success',
        'needs.deploy-astro-dev.result': 'skipped',
        'needs.post-deploy-e2e-dev.result': 'success',
      }).status
    ).toBe(1);

    expect(
      runSummary({
        'needs.detect-changes.result': 'success',
        'needs.detect-changes.outputs.target-env': 'dev',
        'needs.detect-changes.outputs.deploy-astro': 'true',
        'needs.build-astro.result': 'success',
        'needs.deploy-astro-dev.result': 'success',
        'needs.post-deploy-e2e-dev.result': 'skipped',
      }).status
    ).toBe(1);

    expect(
      runSummary({
        'needs.detect-changes.result': 'success',
        'needs.detect-changes.outputs.target-env': 'dev',
        'needs.detect-changes.outputs.deploy-astro': 'true',
        'needs.build-astro.result': 'success',
        'needs.deploy-astro-dev.result': 'success',
        'needs.post-deploy-e2e-dev.result': 'success',
      }).status
    ).toBe(0);
  });
});
