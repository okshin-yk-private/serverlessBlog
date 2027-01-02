// DEV の要保守判断を待つジョブの契約 (docs/deployment.md)。
// GitHub へは接続しない。主体・設定・履歴はすべて架空で、実設定の存在は証明しない。
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

type Step = {
  id?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
};
type Job = {
  needs: string[];
  if: string;
  permissions?: Record<string, string>;
  environment?: unknown;
  concurrency?: unknown;
  outputs?: Record<string, string>;
  steps: Step[];
};
const text = readFileSync('.github/workflows/ci-secure.yml', 'utf8');
const workflow = Bun.YAML.parse(text) as {
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};
const { jobs } = workflow;
const ids = [
  'dev-decision-preflight',
  'dev-decision-name',
  'dev-decision',
  'dev-decision-recheck',
];
const helper = readFileSync('scripts/ci/dev_plan_review.py', 'utf8');
const name = 'dev-maintenance-decision';
const preflightJob = 'needs.dev-decision-preflight';
const nameJob = 'needs.dev-decision-name';
// What has to be true before the job may start or GitHub may see the name.
const proof = [
  "github.run_attempt == '1'",
  `${preflightJob}.result == 'success'`,
  `${nameJob}.result == 'success'`,
  `${nameJob}.outputs.environment == '${name}'`,
  // The copy that was checked as a whole, and every value that this run knows by itself.
  `${nameJob}.outputs.candidate == ${preflightJob}.outputs.candidate`,
  `startsWith(${preflightJob}.outputs.candidate, format('{{"name":"${name}","pr":{0},"run":{1},"base":"{2}","head":"{3}","merge":"{4}","tree":"', ${[
    'github.event.pull_request.number',
    'github.run_id',
    'github.event.pull_request.base.sha',
    'github.event.pull_request.head.sha',
    'github.sha',
  ].join(', ')}))`,
].join(' && ');
const provenName = `\${{ ${proof} && ${nameJob}.outputs.environment || '' }}`;

test('the simulated decision waits, resumes and fails closed', () => {
  const result = spawnSync(
    'python3',
    ['-IS', 'scripts/ci/dev_plan_review.test.py'],
    { encoding: 'utf8', timeout: 30000 }
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toMatch(/Ran [1-9]\d* tests/);
  expect(result.stderr).toContain('OK');
}, 35000);

test('decision jobs hold no AWS access, secret, write permission or state slot', () => {
  expect(workflow.permissions).toEqual({ contents: 'read' });
  for (const id of ids) {
    const job = jobs[id];
    const source = JSON.stringify(job);
    expect(job.permissions ?? {}).toEqual({});
    expect(job.concurrency).toBeUndefined();
    expect(source).not.toMatch(
      /secrets\.|aws|terraform-state|id-token|dev_oidc_auth|artifact|cache/i
    );
    expect(source).not.toMatch(/always\(\)|continue-on-error/);
  }
  // Only the wait refers to the Environment, and it has no checkout or token.
  expect(jobs['dev-decision'].permissions).toEqual({});
  expect(jobs['dev-decision'].steps).toHaveLength(1);
  expect(jobs['dev-decision'].steps[0].env).toBeUndefined();
  expect(
    Object.entries(jobs)
      .filter(([, job]) => job.environment !== undefined)
      .map(([id, job]) => [id, job.environment])
  ).toEqual([
    ['terraform-plan-dev', 'dev'],
    ['dev-decision', provenName],
    ['terraform-plan-prd', 'prod'],
  ]);
});

test('the Environment name is supplied only with the proof that starts the job', () => {
  const [preflight, named, decision, recheck] = ids.map((id) => jobs[id]);
  expect(decision.if).toBe(`!cancelled() && ${proof}`);
  expect(decision.environment).toBe(provenName);
  // The preflight alone cannot name it. The job that does checks the whole
  // candidate and does not start in a cancelled run or a later attempt.
  const candidate = '${{ steps.check.outputs.candidate }}';
  expect(preflight.outputs).toEqual({ candidate });
  expect(named.outputs).toEqual({
    candidate,
    environment: '${{ steps.check.outputs.environment }}',
  });
  expect(named.if).toBe(
    `!cancelled() && github.run_attempt == '1' && ${preflightJob}.result == 'success'`
  );
  // One fixed name, never an input, a variable or a default.
  expect(helper).toContain(`ENVIRONMENT = "${name}"`);
  for (const job of [preflight, named, recheck])
    expect(job.environment).toBeUndefined();
  // A literal reference could create the Environment without protection.
  const literal = new RegExp(
    `^\\s*(?:-\\s+)?(?:environment|name):\\s*['"]?${name}['"]?\\s*(?:#.*)?$`,
    'im'
  );
  expect(`    environment: ${name}`).toMatch(literal);
  expect(`    environment:\n      name: "${name}" # wait`).toMatch(literal);
  const directory = '.github/workflows/';
  for (const file of readdirSync(directory))
    expect(readFileSync(directory + file, 'utf8'), file).not.toMatch(literal);
});

test('the wait starts after the preflight and the recheck after the wait', () => {
  const [preflight, named, decision, recheck] = ids.map((id) => jobs[id]);
  expect(preflight.needs).toEqual(['setup-labels', 'terraform-plan-dev']);
  for (const condition of [
    "github.event_name == 'pull_request'",
    "needs.setup-labels.outputs.base-ref == 'develop'",
    'github.event.pull_request.head.repo.full_name == github.repository',
    "needs.terraform-plan-dev.result == 'success'",
    "needs.terraform-plan-dev.outputs.maintenance-candidate == 'true'",
  ])
    expect(preflight.if).toContain(condition);
  expect(named.needs).toEqual(ids.slice(0, 1));
  expect(decision.needs).toEqual(ids.slice(0, 2));
  expect(recheck.needs).toEqual(ids.slice(0, 3));
  for (const id of ids.slice(0, 3))
    expect(recheck.if).toContain(`needs.${id}.result == 'success'`);
  for (const job of [preflight, named, decision, recheck])
    expect(job.if).not.toContain('||');
  const command = 'python3 -IS scripts/ci/dev_plan_review.py ';
  expect(preflight.steps.at(-1)!.run).toBe(command + 'preflight');
  expect(named.steps.at(-1)!.run).toBe(command + 'name');
  // It reads only the candidate that arrived: no token and no API.
  expect(named.steps.at(-1)!.env).toEqual({
    DEV_DECISION_CANDIDATE:
      '${{ needs.dev-decision-preflight.outputs.candidate }}',
  });
  expect(recheck.steps.at(-1)!.run).toBe(command + 'verify');
  expect(recheck.steps.at(-1)!.env).toEqual({
    GH_TOKEN: '${{ github.token }}',
    DEV_DECISION_CANDIDATE:
      '${{ needs.dev-decision-preflight.outputs.candidate }}',
    DEV_DECISION_ENVIRONMENT:
      '${{ needs.dev-decision-name.outputs.environment }}',
  });
  // No other job can start from, or be skipped by, a human decision.
  for (const [id, job] of Object.entries(jobs)) {
    if (ids.includes(id) || id === 'ci-success') continue;
    expect([job.needs].flat().filter((need) => ids.includes(need))).toEqual([]);
  }
  expect(jobs['ci-success'].needs).toEqual(expect.arrayContaining(ids));
});

test('the helper only reads and never creates or approves anything', () => {
  expect(helper).not.toMatch(/"(?:POST|PUT|PATCH|DELETE)"|graphql|subprocess/);
  expect(text).not.toMatch(/pending_deployments|deployment_protection_rule/);
});
