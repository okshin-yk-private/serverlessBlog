import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const workflow = readFileSync('.github/workflows/ci-secure.yml', 'utf8');
const finalJob = workflow.slice(workflow.indexOf('  ci-success:'));
const gate = finalJob
  .split('      - name: Verify required checks\n')[1]
  .split('        run: |\n')[1];
const gateEnv = (
  Bun.YAML.parse(workflow) as {
    jobs: Record<
      string,
      { steps: { name: string; env?: Record<string, string> }[] }
    >;
  }
).jobs['ci-success'].steps.find(
  (s) => s.name === 'Verify required checks'
)!.env!;

const plan = 'needs.terraform-plan-dev';
const review = 'needs.dev-decision';
const labels = 'needs.setup-labels.outputs';
const eventBase =
  'github.event.pull_request.base.ref || github.event.merge_group.base_ref';
const sameRepository =
  "github.event_name == 'merge_group' || github.event.pull_request.head.repo.full_name == github.repository";
// A same-repository PR into develop that selects no DEV plan. Skipped jobs have
// empty outputs.
const notSelected: Record<string, string> = {
  'github.event_name': 'pull_request',
  'github.run_attempt': '1',
  [eventBase]: 'develop',
  [sameRepository]: 'true',
  [`${labels}.base-ref`]: 'develop',
  [`${labels}.dev-routine`]: 'false',
  [`${labels}.dev-detection`]: 'false/false/',
  [`${plan}.result`]: 'skipped',
  [`${plan}.outputs.decision`]: '',
  [`${plan}.outputs.routine-passed`]: '',
  [`${plan}.outputs.maintenance-candidate`]: '',
  [`${plan}.outputs.plan-exitcode`]: '',
  [`${review}-preflight.result`]: 'skipped',
  [`${review}-name.result`]: 'skipped',
  [`${review}.result`]: 'skipped',
  [`${review}-recheck.result`]: 'skipped',
  [`${review}-recheck.outputs.verified`]: '',
  [`${review}-name.outputs.environment`]: '',
};

function gateResult(overrides: Record<string, string> = {}) {
  const values = { ...notSelected, ...overrides };
  const render = (text: string) =>
    text.replace(
      /\$\{\{\s*([\s\S]*?)\s*\}\}/g,
      (_, expression: string) =>
        values[expression] ??
        (expression.endsWith('.result') ? 'success' : 'false')
    );
  const env = Object.fromEntries(
    Object.entries(gateEnv).map(([key, value]) => [key, render(String(value))])
  );
  return spawnSync('bash', ['-e', '-c', render(gate)], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
  });
}

function runGate(overrides: Record<string, string> = {}) {
  return gateResult(overrides).status;
}

describe('CI aggregate executes the workflow shell', () => {
  test('waits for both mandatory setup jobs and excludes cancelled workflows', () => {
    expect(finalJob).toContain('      - verify-go-toolchain');
    expect(finalJob).toContain('      - verify-config-guards');
    expect(finalJob).toContain('      - setup-labels');
    expect(finalJob).toContain('if: ${{ !cancelled() }}');
    expect(runGate()).toBe(0);
  });

  for (const job of [
    'setup-labels',
    'verify-go-toolchain',
    'verify-config-guards',
    'lint',
    'typecheck',
  ]) {
    for (const result of ['failure', 'cancelled', 'skipped', '']) {
      test(`${job} ${result || 'missing result'} cannot pass`, () => {
        expect(runGate({ [`needs.${job}.result`]: result })).toBe(1);
      });
    }
  }

  test('optional skipped frontend is allowed, required skipped frontend is rejected', () => {
    const skipped = { 'needs.frontend-admin-tests.result': 'skipped' };
    expect(runGate(skipped)).toBe(0);
    expect(
      runGate({
        ...skipped,
        "needs.setup-labels.outputs.has-admin == 'true'": 'true',
      })
    ).toBe(1);
  });

  for (const [name, flag] of [
    ['frontend-astro-tests', 'has-astro'],
    ['frontend-admin-tests', 'has-admin'],
    ['e2e-public-tests', 'has-astro'],
    ['e2e-admin-tests', 'has-admin'],
  ]) {
    test(`${name} skipped is rejected only when its component is required`, () => {
      const skipped = { [`needs.${name}.result`]: 'skipped' };
      expect(runGate(skipped)).toBe(0);
      expect(
        runGate({
          ...skipped,
          [`needs.setup-labels.outputs.${flag} == 'true'`]: 'true',
        })
      ).toBe(1);
    });
  }

  test('public-only PR allows skipped admin and badge jobs', () => {
    expect(
      runGate({
        "needs.setup-labels.outputs.has-astro == 'true'": 'true',
        'needs.frontend-admin-tests.result': 'skipped',
        'needs.e2e-admin-tests.result': 'skipped',
        'needs.coverage-check.result': 'skipped',
      })
    ).toBe(0);
  });

  test('public coverage is enforced in its own job and component gates are wired', () => {
    const publicJob = workflow
      .split('  frontend-astro-tests:')[1]
      .split('  frontend-admin-tests:')[0];
    const adminJob = workflow
      .split('  frontend-admin-tests:')[1]
      .split('  e2e-public-tests:')[0];
    expect(publicJob).toContain('run: bun run test:coverage -- --run');
    expect(publicJob).toContain(
      "if: needs.setup-labels.outputs.has-astro == 'true'"
    );
    expect(adminJob).toContain(
      "if: needs.setup-labels.outputs.has-admin == 'true'"
    );
    expect(workflow).toContain(
      'has-astro: ${{ steps.frontend-changes.outputs.astro }}'
    );
    expect(workflow).toContain(
      'has-admin: ${{ steps.frontend-changes.outputs.admin }}'
    );
    expect(workflow).toContain(
      'has-go: ${{ steps.frontend-changes.outputs.go }}'
    );
    expect(workflow).toContain(
      'has-terraform: ${{ steps.frontend-changes.outputs.terraform }}'
    );
    expect(workflow).toContain(
      'has-deploy-scripts: ${{ steps.frontend-changes.outputs.deploy-scripts }}'
    );
    expect(workflow).toContain(
      'bash scripts/ci/detect-changes.sh ci "$BASE_SHA" "$HEAD_SHA" >> "$GITHUB_OUTPUT"'
    );
  });

  const selected = "needs.setup-labels.outputs.dev-routine == 'true'";
  const lambdas = "needs.terraform-build-lambdas.outputs.verified == 'true'";
  const routine: Record<string, string> = {
    [selected]: 'true',
    'needs.setup-labels.outputs.dev-routine': 'true',
    [`${labels}.dev-detection`]: 'true/true/',
    [lambdas]: 'true',
    'needs.terraform-fmt.outputs.fmt-outcome': 'success',
    'needs.terraform-validate-dev.outputs.validated': 'success',
    [`${plan}.result`]: 'success',
    [`${plan}.outputs.decision`]: 'routine',
    [`${plan}.outputs.routine-passed`]: 'true',
    [`${plan}.outputs.maintenance-candidate`]: 'false',
    [`${plan}.outputs.plan-exitcode`]: '2',
  };
  for (const name of [
    'terraform-fmt',
    'terraform-build-lambdas',
    'terraform-validate-dev',
    'terraform-plan-dev',
  ]) {
    const required = gate
      .split(`needs.${name}.result }}" "\${{ `)[1]
      .split(' }}')[0];
    test(`${name} is required by the DEV decision`, () => {
      expect(required).toContain(selected);
      for (const result of ['failure', 'skipped', 'cancelled', '']) {
        expect(runGate({ ...routine, [`needs.${name}.result`]: result })).toBe(
          1
        );
      }
    });
    routine[required] = 'true';
  }
  const decided: Record<string, string> = {
    ...routine,
    [`${plan}.outputs.decision`]: 'maintenance',
    [`${plan}.outputs.routine-passed`]: 'false',
    [`${plan}.outputs.maintenance-candidate`]: 'true',
    [`${review}-preflight.result`]: 'success',
    [`${review}-name.result`]: 'success',
    [`${review}.result`]: 'success',
    [`${review}-recheck.result`]: 'success',
    [`${review}-recheck.outputs.verified`]: 'true',
    [`${review}-name.outputs.environment`]: 'dev-maintenance-decision',
  };
  const queue = {
    'github.event_name': 'merge_group',
    [eventBase]: 'refs/heads/develop',
  };

  test('a routine plan passes the PR and the queue with exact evidence only', () => {
    for (const event of [{}, queue]) {
      const success = { ...routine, ...event };
      for (const code of ['0', '2']) {
        const result = gateResult({
          ...success,
          [`${plan}.outputs.plan-exitcode`]: code,
        });
        expect(result.status, result.stdout).toBe(0);
        expect(result.stdout).toContain('DEV decision: routine');
      }
      for (const key of [
        lambdas,
        'needs.terraform-fmt.outputs.fmt-outcome',
        'needs.terraform-validate-dev.outputs.validated',
        'needs.setup-labels.outputs.dev-routine',
        ...Object.keys(routine).filter((key) => key.startsWith(plan)),
      ]) {
        for (const value of ['', 'skipped', 'true/', '*']) {
          expect(runGate({ ...success, [key]: value }), key).toBe(1);
        }
      }
      // Evidence of a decision next to a routine plan is contamination.
      for (const key of Object.keys(decided).filter((key) =>
        key.startsWith(review)
      )) {
        expect(runGate({ ...success, [key]: decided[key] }), key).toBe(1);
      }
    }
    for (const event of ['push', 'workflow_dispatch', '']) {
      expect(runGate({ ...routine, 'github.event_name': event })).toBe(1);
    }
  });

  test('a decided maintenance candidate passes only its own first PR run', () => {
    const result = gateResult(decided);
    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain(
      '通常許可ではなく、統合候補の新しい計画で再判定が必要'
    );
    expect(result.stdout).not.toContain('DEV decision: routine');
    for (const key of Object.keys(decided).filter(
      (key) => key.startsWith(review) || key.startsWith(plan)
    )) {
      for (const value of [
        '',
        'failure',
        'cancelled',
        'skipped',
        'timed_out',
        decided[key] === 'true' ? 'false' : 'unknown',
      ]) {
        expect(runGate({ ...decided, [key]: value }), key).toBe(1);
      }
    }
    for (const change of [
      queue,
      { 'github.run_attempt': '2' },
      { 'github.run_attempt': '' },
      { [`${plan}.outputs.routine-passed`]: 'true' },
      { [`${plan}.outputs.plan-exitcode`]: '0' },
      { [`${plan}.outputs.decision`]: 'routine' },
      { [`${plan}.outputs.decision`]: 'prohibited' },
      { [`${plan}.outputs.decision`]: 'indeterminate' },
      { 'needs.setup-labels.outputs.dev-routine': 'false' },
      { [lambdas]: 'false' },
      // GitHub expressions ignore case; the aggregate does not.
      {
        [`${review}-name.outputs.environment`]: 'DEV-MAINTENANCE-DECISION',
      },
      { [`${review}-name.outputs.environment`]: 'dev' },
    ]) {
      expect(runGate({ ...decided, ...change }), JSON.stringify(change)).toBe(
        1
      );
    }
  });

  test('a rejected or undecided plan is never green', () => {
    const waiting = { ...decided };
    for (const key of Object.keys(decided)) {
      if (key.startsWith(review)) waiting[key] = notSelected[key];
    }
    for (const event of [{}, queue]) {
      for (const decision of ['maintenance', 'prohibited', 'indeterminate']) {
        for (const candidate of ['true', 'false']) {
          const result = gateResult({
            ...waiting,
            ...event,
            [`${plan}.outputs.decision`]: decision,
            [`${plan}.outputs.maintenance-candidate`]: candidate,
          });
          expect(result.status).toBe(1);
          expect(result.stdout).toContain('missing or rejected evidence');
        }
      }
    }
  });

  test('an unselected DEV plan requires every DEV job to be skipped', () => {
    expect(gateResult(queue).stdout).toContain('DEV decision: not selected');
    expect(runGate(queue)).toBe(0);
    expect(runGate({ 'needs.setup-labels.outputs.dev-routine': '' })).toBe(1);
    for (const key of Object.keys(notSelected).filter(
      (key) => key.startsWith(plan) || key.startsWith(review)
    )) {
      expect(runGate({ [key]: 'success' }), key).toBe(1);
      expect(runGate({ [key]: 'true' }), key).toBe(1);
    }
  });

  // setup-labels can succeed although one of its outputs is lost or wrong.
  const components = [
    'has-terraform',
    'has-go',
    'has-infrastructure',
    'has-astro',
    'has-admin',
    'has-deploy-scripts',
  ].map((name) => `${labels}.${name}`);
  const goOnly = {
    [`${labels}.has-go`]: 'true',
    [`${labels}.has-infrastructure`]: 'true',
    [`${labels}.dev-detection`]: 'true/true/',
  };

  test('a lost base or detection never turns a required DEV plan into a skip', () => {
    for (const event of [{}, queue]) {
      // Without the base, setup-labels itself reports that nothing is selected.
      for (const base of ['', 'unknown', 'main', 'refs/heads/develop', '*']) {
        for (const detected of [{}, goOnly, routine]) {
          const result = gateResult({
            ...event,
            ...detected,
            [`${labels}.base-ref`]: base,
          });
          expect(result.status, base).toBe(1);
          expect(result.stdout).toContain('Job selection against the event');
        }
      }
      expect(runGate({ ...event, ...routine, ...goOnly })).toBe(0);
      expect(runGate({ ...event, ...goOnly })).toBe(1);
      for (const key of [...components, `${labels}.dev-detection`]) {
        for (const value of ['', 'unknown', 'TRUE', '*']) {
          expect(runGate({ ...event, [key]: value }), key).toBe(1);
          expect(runGate({ ...event, ...routine, [key]: value }), key).toBe(1);
        }
      }
      // A direct change or undeployed infrastructure contradicts "no plan".
      for (const key of components.slice(0, 3))
        expect(runGate({ ...event, [key]: 'true' }), key).toBe(1);
      for (const [detection, skipped, planned] of [
        ['true/true/', 1, 0],
        ['true/false/', 1, 0],
        ['false/true/true', 1, 0],
        ['false/true/false', 0, 1],
        ['false/false/', 0, 1],
        ['false/true/', 1, 1],
        ['false/true/unknown', 1, 1],
        ['/true/false', 1, 1],
        ['false//false', 1, 1],
      ] as const) {
        const values = { ...event, [`${labels}.dev-detection`]: detection };
        expect(runGate(values), detection).toBe(skipped);
        expect(runGate({ ...routine, ...values }), detection).toBe(planned);
      }
    }
  });

  test('the base comes from the event, and only develop requires the DEV plan', () => {
    const fork = { [sameRepository]: 'false' };
    const main = { [eventBase]: 'main', [`${labels}.base-ref`]: 'main' };
    const mainQueue = { ...queue, ...main, [eventBase]: 'refs/heads/main' };
    // Documentation, a site change and a Go change need no DEV plan there.
    for (const event of [fork, main, { ...main, ...fork }, mainQueue]) {
      for (const detected of [
        {},
        { [`${labels}.dev-detection`]: 'false/true/' },
        goOnly,
      ]) {
        expect(runGate({ ...event, ...detected })).toBe(0);
        // A DEV plan for them is a wrong selection, even if it succeeded.
        expect(runGate({ ...routine, ...event, ...detected })).toBe(1);
      }
    }
    for (const base of ['', 'release', 'develop/x', 'refs/heads/main']) {
      for (const event of [{}, queue])
        expect(runGate({ ...event, [eventBase]: base }), base).toBe(1);
      expect(
        runGate({ [eventBase]: base, [`${labels}.base-ref`]: base }),
        base
      ).toBe(1);
    }
  });

  test('optional failures are never accepted', () => {
    expect(runGate({ 'needs.terraform-plan-prd.result': 'failure' })).toBe(1);
  });

  test('fork Terraform PRs may skip plan while same-repo PRs and merge_group require it', () => {
    const devPlanExpr =
      "(needs.setup-labels.outputs.has-terraform == 'true' || needs.setup-labels.outputs.dev-routine == 'true') && needs.setup-labels.outputs.base-ref == 'develop' && (github.event_name == 'merge_group' || github.event.pull_request.head.repo.full_name == github.repository)";
    const prdPlanExpr =
      "needs.setup-labels.outputs.has-terraform == 'true' && needs.setup-labels.outputs.base-ref == 'main' && (github.event_name == 'merge_group' || github.event.pull_request.head.repo.full_name == github.repository)";

    expect(gate).toContain(devPlanExpr);
    expect(gate).toContain(prdPlanExpr);
    expect(
      runGate({
        'needs.terraform-plan-dev.result': 'skipped',
        [devPlanExpr]: 'false',
      })
    ).toBe(0);
    for (const result of ['skipped', 'cancelled', 'failure', '']) {
      expect(
        runGate({
          'needs.terraform-plan-dev.result': result,
          [devPlanExpr]: 'true',
        })
      ).toBe(1);
    }
    expect(
      runGate({
        'needs.terraform-plan-prd.result': 'skipped',
        [prdPlanExpr]: 'true',
      })
    ).toBe(1);
  });
});

describe('job gating no longer depends on PR labels', () => {
  const triggerBlock = workflow.slice(
    workflow.indexOf('on:\n'),
    workflow.indexOf('concurrency:')
  );

  test('the labeled/unlabeled PR events no longer trigger CI', () => {
    expect(triggerBlock).toContain('types: [opened, synchronize, reopened]');
    expect(triggerBlock).not.toContain('labeled');
    expect(triggerBlock).not.toContain('unlabeled');
  });

  test('the PR-label-reading step (gh api pulls/.../labels) has been removed', () => {
    expect(workflow).not.toContain('id: check-labels');
    expect(workflow).not.toContain('.labels[].name');
    expect(workflow).not.toContain('has_label');
  });

  test('has-go, has-terraform and has-deploy-scripts are sourced from path detection', () => {
    const setupLabelsJob = workflow
      .split('  setup-labels:\n')[1]
      .split(/\n {2}[a-zA-Z][\w-]*:\n/)[0];
    expect(setupLabelsJob).not.toContain('steps.check-labels');
    for (const output of ['has-go', 'has-terraform', 'has-deploy-scripts']) {
      expect(setupLabelsJob).toContain(
        `${output}: \${{ steps.frontend-changes.outputs.`
      );
    }
  });

  test('the auto-labeler step, if kept, only labels PRs for display', () => {
    // The auto-labeler step may remain for PR display purposes, but no job
    // condition may branch on a PR's *label list* (as opposed to the
    // `setup-labels` job name/id, or the path-derived `has-*` outputs).
    expect(workflow).not.toMatch(/if:[^\n]*pull_request\.labels/);
    expect(workflow).not.toMatch(/if:[^\n]*contains\([^)]*labels/);
  });
});

// Issue #743 item 1: govulncheck already runs pinned (v1.8.0) in
// security-scan.yml's dependency-audit job, which is not gated by results and
// runs on every PR. The unpinned, continue-on-error duplicate in go-lint was
// pure overhead with no gating value.
describe('go-lint no longer duplicates govulncheck', () => {
  test('the unpinned, ignored govulncheck step has been removed from ci-secure.yml', () => {
    expect(workflow).not.toContain('govulncheck@latest');
    expect(workflow).not.toContain('Go vulnerability check');
  });

  test('golangci-lint remains the only tool step in go-lint', () => {
    const goLintJob = workflow
      .split('\n  go-lint:\n')[1]
      .split(/\n {2}[a-zA-Z][\w-]*:\n/)[0];
    expect(goLintJob).toContain('golangci-lint-action');
    expect(goLintJob).not.toContain('govulncheck');
  });
});

// Issue #743 item 2: lint/typecheck never branch on setup-labels outputs
// (they always run, no if: gate), so waiting on that job only delayed their
// start with no gating benefit. ci-success still needs both jobs directly,
// so the required-check surface is unchanged.
describe('lint and typecheck no longer wait on setup-labels', () => {
  for (const job of ['lint', 'typecheck']) {
    test(`${job} job has no needs: [setup-labels]`, () => {
      const jobBlock = workflow
        .split(new RegExp(`\\n  ${job}:\\n`))[1]
        .split(/\n {2}[a-zA-Z][\w-]*:\n/)[0];
      expect(jobBlock).not.toMatch(/needs:\s*\[setup-labels\]/);
      expect(jobBlock).not.toContain('needs.setup-labels.outputs');
    });
  }

  test('ci-success still declares lint and typecheck as required needs', () => {
    // Failure-blocks-the-gate behavior for these jobs is already covered by
    // the "cannot pass" loop above; this only guards that dropping
    // needs.setup-labels from the jobs above did not also drop them from
    // ci-success's own `needs:` list.
    expect(finalJob).toContain('      - lint');
    expect(finalJob).toContain('      - typecheck');
  });
});
