import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';

test('weekly production release rejects stale, untested or changed candidates', () => {
  const result = spawnSync(
    'python3',
    ['tests/config/weekly_release_test.py', '-v'],
    {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    }
  );
  expect(result.stderr).toContain('OK');
  expect(result.status).toBe(0);
});

// Python exercises the API controller. These assertions pin the Actions-side
// approval boundary and the single writer shared by both triggers.
test('only the reviewed fallback or first schedule reaches the serialized writer', async () => {
  const workflow = Bun.YAML.parse(
    await Bun.file('.github/workflows/weekly-production-release.yml').text()
  ) as {
    on: { workflow_dispatch: { inputs: { operation: { default: string } } } };
    concurrency?: unknown;
    jobs: Record<
      string,
      {
        needs?: string | string[];
        if: string;
        environment?: string;
        concurrency?: unknown;
        steps: { run?: string; with?: Record<string, string> }[];
      }
    >;
  };
  const { inspect, approve, release } = workflow.jobs;
  expect(workflow.on.workflow_dispatch.inputs.operation.default).toBe(
    'diagnostic'
  );
  expect(workflow.concurrency).toBeUndefined();
  expect(approve.environment).toBe('weekly-release-fallback');
  expect(approve.needs).toBe('inspect');
  expect(approve.if).toContain("needs.inspect.outputs.route == 'fallback'");
  expect(approve.concurrency).toBeUndefined();
  expect(inspect.concurrency).toBeUndefined();
  expect(release.concurrency).toEqual({
    group: 'weekly-production-release',
    'cancel-in-progress': false,
  });
  expect(release.needs).toEqual(['inspect', 'approve']);
  expect(release.if).toContain("needs.approve.result == 'success'");
  expect(release.if).toContain("github.run_attempt == '1'");
  const writers = release.steps.filter(
    (s) => s.with?.['permission-contents'] === 'write'
  );
  expect(writers).toHaveLength(1);
  const authorize = release.steps.findIndex((s) =>
    s.run?.endsWith('weekly_release.py authorize')
  );
  expect(authorize).toBeGreaterThanOrEqual(0);
  expect(release.steps.indexOf(writers[0])).toBeGreaterThan(authorize);
  for (const job of [inspect, approve]) {
    expect(
      job.steps.some((s) => s.with?.['permission-contents'] === 'write')
    ).toBe(false);
  }
});
