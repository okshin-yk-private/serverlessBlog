import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * PR CI (ci-secure.yml) で tests/config を動かすジョブが、Chromium を自分で用意すること。
 *
 * e2e-admin-auth / e2e-cleanup などは送信先の境界や Cookie の扱いを実際の Chromium で
 * 確かめる。ブラウザはランナーに事前配置されている保証がなく、別ジョブの導入にも
 * 依存できない (ジョブごとに別マシン)。キャッシュが空でも必ず導入し、使えなければ
 * テストより前に明示的に失敗させる。テスト側で skip して通すことはしない。
 */

const ROOT = resolve(import.meta.dir, '../..');
const workflow = readFileSync(
  resolve(ROOT, '.github/workflows/ci-secure.yml'),
  'utf8'
);

function job(name: string): string {
  const body = workflow.split(/^jobs:\n/m)[1];
  for (const chunk of body.split(/^(?= {2}[A-Za-z0-9_-]+:\n)/m)) {
    if (chunk.startsWith(`  ${name}:\n`)) return chunk;
  }
  throw new Error(`job ${name} not found`);
}

function stepIndex(chunk: string, name: string): number {
  const i = chunk.indexOf(`- name: ${name}`);
  expect(i).toBeGreaterThan(-1);
  return i;
}

describe('ci-secure.yml provides Chromium to the config tests', () => {
  const lint = job('lint');

  test('the job that runs test:unit:config is the lint job', () => {
    const runners = workflow
      .split(/^jobs:\n/m)[1]
      .split(/^(?= {2}[A-Za-z0-9_-]+:\n)/m)
      .filter((c) => c.includes('bun run test:unit:config'))
      .map((c) => c.match(/^ {2}([A-Za-z0-9_-]+):/)?.[1]);
    expect(runners).toEqual(['lint']);
  });

  test('Chromium is installed (cache miss) or its system deps installed (cache hit) before the tests', () => {
    const tests = stepIndex(lint, 'Test CI configuration guards');
    const install = stepIndex(
      lint,
      'Install Playwright browsers and dependencies'
    );
    const deps = stepIndex(lint, 'Install Playwright system dependencies only');
    const verify = stepIndex(
      lint,
      'Verify Chromium is available for the config tests'
    );
    expect(install).toBeLessThan(tests);
    expect(deps).toBeLessThan(tests);
    expect(verify).toBeLessThan(tests);
    expect(lint).toContain(
      "if: steps.playwright-cache.outputs.cache-hit != 'true'\n        run: bunx playwright install --with-deps chromium"
    );
    expect(lint).toContain(
      "if: steps.playwright-cache.outputs.cache-hit == 'true'"
    );
    expect(lint).toContain('bunx playwright install-deps chromium');
    expect(lint).toContain('path: ~/.cache/ms-playwright');
    expect(lint).toContain(
      'key: ${{ runner.os }}-playwright-${{ steps.playwright-version.outputs.version }}'
    );
  });

  test('a missing browser fails the job explicitly instead of being skipped', () => {
    const verify = lint.slice(
      stepIndex(lint, 'Verify Chromium is available for the config tests')
    );
    expect(verify).toContain('chromium.launch()');
    expect(lint).not.toContain('continue-on-error');
    // ブラウザ不在を理由に tests/config を skip する仕組みを入れない
    expect(lint).not.toMatch(/SKIP_BROWSER|PLAYWRIGHT_SKIP/);
    for (const file of readdirSync(resolve(ROOT, 'tests/config'))) {
      if (!file.endsWith('.ts')) continue;
      const src = readFileSync(resolve(ROOT, 'tests/config', file), 'utf8');
      expect(src).not.toMatch(/test\.skipIf\([^)]*chromium/i);
    }
  });
});
