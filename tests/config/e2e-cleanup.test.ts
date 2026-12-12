import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * cleanup-test-data CLI と global-teardown の認証経路 (静的 + サブプロセス)。
 * ネットワークには出ない: 拒否はログイン (ブラウザ起動) より前に起きる。
 */

const ROOT = resolve(import.meta.dir, '../..');
const CLI = resolve(ROOT, 'tests/e2e/cleanup-test-data.ts');
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8');

describe('cleanup-test-data CLI', () => {
  test('refuses a cross-origin VITE_API_BASE_URL before logging in', async () => {
    const proc = Bun.spawn(['bun', CLI, '--dry-run'], {
      env: {
        ...process.env,
        CLEANUP_TARGET_ENV: 'dev',
        BASE_URL: 'https://dev.example.invalid',
        ADMIN_BASE_URL: undefined,
        VITE_API_BASE_URL: 'https://api.example.invalid/api',
        TEST_ADMIN_EMAIL: 'admin@example.invalid',
        TEST_ADMIN_PASSWORD: 'fake-password',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('Refusing to send admin credentials');
    expect(stdout + stderr).not.toContain('fake-password');
  }, 15000);

  test('uses the session-scoped admin API client, not a bare request context', () => {
    const src = read('tests/e2e/cleanup-test-data.ts');
    expect(src).toContain('obtainAdminSession(');
    expect(src).toContain('createAdminApiClient(');
    expect(src).not.toContain('request.newContext(');
  });
});

describe('global-teardown', () => {
  test('does not delete data and does not swallow failures', () => {
    const src = read('tests/e2e/global-teardown.ts');
    expect(src).toContain('verifyAdminPostList');
    expect(src).not.toContain('cleanupE2ETestData');
    expect(src).not.toContain('request.newContext(');
    expect(src).not.toMatch(/catch\s*\(/);
  });
});
