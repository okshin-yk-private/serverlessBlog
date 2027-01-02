import { createRouteIndex, routeBucket } from './routeIndex';
import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const MAIN_TF_URL = new URL(
  '../../terraform/modules/cdn/main.tf',
  import.meta.url
);
const VIEWER_GUARD_URL = new URL(
  '../../terraform/modules/cdn/functions/viewer-guard.js.tftpl',
  import.meta.url
);
const PUBLIC_RESPONSE_URL = new URL(
  '../../terraform/modules/cdn/functions/public-response.js.tftpl',
  import.meta.url
);

const CLOUDFRONT_FUNCTION_MAX_BYTES = 10240;
const SYNTHETIC_BASIC_CREDS = 'dummy-user:dummy-pass-1234';
const SYNTHETIC_BASIC_HEADER = `Basic ${Buffer.from(SYNTHETIC_BASIC_CREDS, 'utf8').toString('base64')}`;
const SYNTHETIC_SESSION_TOKEN = 'A'.repeat(48);

const ALLOWED_ERROR_LOGS = new Set([
  'public_ssg_error:guard',
  'public_ssg_error:preprocess',
  'public_ssg_error:kvs_init',
  'public_ssg_error:revision_get',
  'public_ssg_error:revision_invalid',
  'public_ssg_error:route_key',
  'public_ssg_error:route_get',
  'public_ssg_error:route_parse',
  'public_ssg_error:route_invalid',
  'public_ssg_error:route_apply',
]);

// Execute the actual deployed Terraform heredoc, not a duplicate routing model.
const routeFixture = Object.fromEntries(
  createRouteIndex('r200-current', [
    'index.html',
    'posts/example/index.html',
    'posts/a/index.html',
    'sitemap-index.xml',
    'rss.xml',
    'robots.txt',
    'favicon.svg',
    '404.html',
  ]).map((item) => [item.Key, item.Value])
);

const EMPTY_BUCKET_PATH = (() => {
  for (let i = 0; i < 200; i++) {
    const candidate = `/empty-bucket-probe-${i}/index.html`;
    const bucketKey = `routes:v1:r200-current:${routeBucket(candidate)}`;
    if (routeFixture[bucketKey] === '[]') {
      return `/empty-bucket-probe-${i}/`;
    }
  }
  throw new Error('Could not find an empty bucket path in fixture');
})();

interface RenderOptions {
  enabled?: boolean;
  basicCreds?: string;
  sessionToken?: string;
}

interface HarnessOptions {
  enabled?: boolean;
  get?: (key: string) => Promise<unknown> | unknown;
  kvsFactory?: () => unknown;
  omitConsole?: boolean;
  logImpl?: (...args: unknown[]) => void;
}

function renderFunctionSource(
  name: 'public_ssg' | 'public_combined',
  options: RenderOptions = {}
): string {
  const enabled = options.enabled ?? true;
  const basicCreds =
    options.basicCreds ?? (enabled ? SYNTHETIC_BASIC_CREDS : ':');
  const sessionToken =
    options.sessionToken ?? (enabled ? SYNTHETIC_SESSION_TOKEN : '');
  const tf = readFileSync(MAIN_TF_URL, 'utf8');
  const match = tf.match(
    new RegExp(
      `resource "aws_cloudfront_function" "${name}" \\{[\\s\\S]*?code\\s*= <<-EOF\\n([\\s\\S]*?\\n)EOF`
    )
  );
  if (!match) {
    throw new Error(`Could not extract CloudFront Function ${name}`);
  }
  const basicHeader = `Basic ${Buffer.from(basicCreds, 'utf8').toString('base64')}`;
  const guard = readFileSync(VIEWER_GUARD_URL, 'utf8')
    .replaceAll('${enabled}', String(enabled))
    .replaceAll('${basic_auth}', JSON.stringify(basicHeader))
    .replaceAll('${session_token}', JSON.stringify(sessionToken));
  return match[1].replace('${local.viewer_guard}', guard);
}

function loadRoutingHarness(
  name: 'public_ssg' | 'public_combined',
  options: HarnessOptions = {}
) {
  const enabled = options.enabled ?? true;
  const get =
    options.get ??
    (async (key: string) =>
      key === 'activeRevision' ? 'r200-current' : routeFixture[key]);
  const logs: unknown[][] = [];
  const source = renderFunctionSource(name, { enabled });
  const executable = source.replace("import cf from 'cloudfront';", '');
  const kvsFactory = options.kvsFactory ?? (() => ({ get }));
  const sandbox: Record<string, unknown> = {
    cf: { kvs: kvsFactory },
  };
  if (options.omitConsole) {
    sandbox.console = undefined;
  } else {
    sandbox.console = {
      log: (...args: unknown[]) => {
        logs.push(args);
        if (options.logImpl) {
          options.logImpl(...args);
        }
      },
    };
  }
  const evaluated = runInNewContext(
    `${executable}\n({ handler, consoleType: typeof console, consoleValue: console })`,
    sandbox
  ) as {
    handler: (event: unknown) => Promise<Record<string, any>>;
    consoleType: string;
    consoleValue: unknown;
  };
  return {
    handler: evaluated.handler,
    logs,
    consoleType: evaluated.consoleType,
    consoleValue: evaluated.consoleValue,
  };
}

function makeEvent(
  uri: string,
  options: {
    method?: 'GET' | 'HEAD';
    auth?: string | null;
    cookie?: string;
    extraHeaders?: Record<string, { value: string }>;
    querystring?: Record<string, { value: string }>;
  } = {}
) {
  const headers: Record<string, { value: string }> = {
    ...(options.extraHeaders ?? {}),
  };
  if (options.auth === undefined) {
    headers.authorization = { value: SYNTHETIC_BASIC_HEADER };
  } else if (options.auth !== null) {
    headers.authorization = { value: options.auth };
  }
  const cookies: Record<string, { value: string }> = {};
  if (options.cookie !== undefined) {
    cookies['__Host-dev-access'] = { value: options.cookie };
  }
  return {
    request: {
      method: options.method ?? 'GET',
      uri,
      querystring: options.querystring ?? {},
      headers,
      cookies,
    },
  };
}

describe.each(['public_ssg', 'public_combined'] as const)(
  '%s routing and exceptions',
  (name) => {
    test.each(['GET', 'HEAD'] as const)(
      'rewrites normal %s routes to active release silently (auth ON)',
      async (method) => {
        const { handler, logs } = loadRoutingHarness(name, { enabled: true });
        const result = await handler(makeEvent('/posts/example/', { method }));
        expect(result.method).toBe(method);
        expect(result.uri).toBe(
          '/releases/r200-current/posts/example/index.html'
        );
        expect(logs).toHaveLength(0);
      }
    );

    test.each(['GET', 'HEAD'] as const)(
      'rewrites normal %s routes without auth headers when auth is OFF',
      async (method) => {
        const { handler, logs } = loadRoutingHarness(name, { enabled: false });
        const result = await handler(
          makeEvent('/posts/example/', { method, auth: null })
        );
        expect(result.method).toBe(method);
        expect(result.uri).toBe(
          '/releases/r200-current/posts/example/index.html'
        );
        expect(logs).toHaveLength(0);
      }
    );

    test.each([
      ['/', '/index.html'],
      ['/posts/a', '/posts/a/index.html'],
      ['/posts/a/', '/posts/a/index.html'],
      ['/sitemap-index.xml', '/sitemap-index.xml'],
      ['/rss.xml', '/rss.xml'],
      ['/robots.txt', '/robots.txt'],
      ['/favicon.svg', '/favicon.svg'],
      ['/404.html', '/404.html'],
    ])('versions public path %s without logging', async (uri, suffix) => {
      const { handler, logs } = loadRoutingHarness(name);
      const result = await handler(makeEvent(uri));
      expect(result.uri).toBe('/releases/r200-current' + suffix);
      expect(logs).toHaveLength(0);
    });

    test.each([
      '/_astro/app.hash.js',
      '/api',
      '/api/posts',
      '/admin',
      '/admin/',
      '/images/a.png',
    ])(
      'preserves excluded behavior %s without touching KVS or logging',
      async (uri) => {
        let kvsReads = 0;
        const { handler, logs } = loadRoutingHarness(name, {
          get: async () => {
            kvsReads++;
            throw new Error('KVS must not be called for excluded paths');
          },
        });
        const result = await handler(makeEvent(uri));
        expect(result.uri).toBe(uri);
        expect(kvsReads).toBe(0);
        expect(logs).toHaveLength(0);
      }
    );

    test('enforces scanner -> auth -> /releases -> excluded -> KVS ordering when auth ON', async () => {
      let kvsReads = 0;
      const { handler, logs } = loadRoutingHarness(name, {
        enabled: true,
        get: async (key) => {
          kvsReads++;
          return key === 'activeRevision' ? 'r200-current' : routeFixture[key];
        },
      });

      // 1. Scanner target returns 404 before auth (even without credentials)
      expect(
        (await handler(makeEvent('/.env', { auth: null }))).statusCode
      ).toBe(404);
      expect(
        (await handler(makeEvent('/%E0%A4%A', { auth: null }))).statusCode
      ).toBe(404);

      // 2. Unauthenticated requests return 401 before /releases, excluded paths, or KVS
      for (const uri of [
        '/',
        '/releases/r100/index.html',
        '/_astro/a.js',
        '/api/posts',
      ]) {
        expect((await handler(makeEvent(uri, { auth: null }))).statusCode).toBe(
          401
        );
        expect(
          (await handler(makeEvent(uri, { auth: 'Bearer forged' }))).statusCode
        ).toBe(401);
      }

      // 3. Valid session cookie authenticates and is stripped before forwarding
      const cookieRes = await handler(
        makeEvent('/api/posts', {
          auth: 'Bearer cognito-token',
          cookie: SYNTHETIC_SESSION_TOKEN,
        })
      );
      expect(cookieRes.uri).toBe('/api/posts');
      expect(cookieRes.cookies['__Host-dev-access']).toBeUndefined();
      expect(cookieRes.headers.authorization.value).toBe(
        'Bearer cognito-token'
      );

      // 4. /releases rejected with 404 before KVS
      expect(
        (await handler(makeEvent('/releases/r100/index.html'))).statusCode
      ).toBe(404);

      expect(kvsReads).toBe(0);
      expect(logs).toHaveLength(0);
    });

    test.each([
      '/releases',
      '/releases/r100-old/posts/example/index.html',
      '/releases%2fr100-old/index.html',
      '/_astro/../releases/r100-old/index.html',
    ])(
      'rejects internal viewer path %s with 404 silently (auth OFF)',
      async (uri) => {
        let kvsReads = 0;
        const { handler, logs } = loadRoutingHarness(name, {
          enabled: false,
          get: async () => {
            kvsReads++;
            throw new Error('KVS must not be called for internal viewer paths');
          },
        });
        const result = await handler(makeEvent(uri, { auth: null }));
        expect(result).toEqual({
          statusCode: 404,
          statusDescription: 'Not Found',
          headers: { 'cache-control': { value: 'no-store' } },
        });
        expect(kvsReads).toBe(0);
        expect(logs).toHaveLength(0);
      }
    );

    test.each([
      '/releases',
      '/releases/r100-old/posts/example/index.html',
      '/releases%2fr100-old/index.html',
      '/_astro/../releases/r100-old/index.html',
    ])(
      'rejects internal viewer path %s with 404 silently after auth (auth ON)',
      async (uri) => {
        let kvsReads = 0;
        const { handler, logs } = loadRoutingHarness(name, {
          enabled: true,
          get: async () => {
            kvsReads++;
            throw new Error('KVS must not be called for internal viewer paths');
          },
        });
        const result = await handler(makeEvent(uri));
        expect(result).toEqual({
          statusCode: 404,
          statusDescription: 'Not Found',
          headers: { 'cache-control': { value: 'no-store' } },
        });
        expect(kvsReads).toBe(0);
        expect(logs).toHaveLength(0);
      }
    );

    test.each([
      ['missing route', '/missing/', 'GET'],
      ['missing route HEAD', '/missing/', 'HEAD'],
      ['empty index bucket route', EMPTY_BUCKET_PATH, 'GET'],
    ] as const)(
      'serves same-release 404 and clears conditional headers for %s silently',
      async (_label, uri, method) => {
        const { handler, logs } = loadRoutingHarness(name, { enabled: true });
        const result = await handler(
          makeEvent(uri, {
            method,
            extraHeaders: {
              'if-none-match': { value: '"etag-1"' },
              'if-modified-since': { value: 'Wed, 01 Jan 2025 00:00:00 GMT' },
              'if-match': { value: '"etag-2"' },
              'if-unmodified-since': { value: 'Wed, 01 Jan 2025 00:00:00 GMT' },
              range: { value: 'bytes=0-1' },
              'if-range': { value: '"etag-3"' },
            },
          })
        );
        expect(result.method).toBe(method);
        expect(result.uri).toBe('/releases/r200-current/404.html');
        expect(result.headers['x-blog-public-not-found']).toEqual({
          value: '1',
        });
        for (const header of [
          'if-none-match',
          'if-modified-since',
          'if-match',
          'if-unmodified-since',
          'range',
          'if-range',
        ]) {
          expect(result.headers[header]).toBeUndefined();
        }
        expect(logs).toHaveLength(0);
      }
    );

    test('strips forged x-blog-public-not-found marker on real routes', async () => {
      const { handler, logs } = loadRoutingHarness(name);
      const result = await handler(
        makeEvent('/', {
          extraHeaders: { 'x-blog-public-not-found': { value: '1' } },
        })
      );
      expect(result.uri).toBe('/releases/r200-current/index.html');
      expect(result.headers['x-blog-public-not-found']).toBeUndefined();
      expect(logs).toHaveLength(0);
    });

    test('handles top-level cf.kvs() throw without crashing and keeps guard/exclusions intact', async () => {
      const { handler, logs } = loadRoutingHarness(name, {
        enabled: true,
        kvsFactory: () => {
          throw new Error('DUMMY_KVS_INIT_ERROR');
        },
      });

      // Auth, scanner denial, /releases denial, and excluded paths still work silently
      expect(
        (await handler(makeEvent('/.env', { auth: null }))).statusCode
      ).toBe(404);
      expect((await handler(makeEvent('/', { auth: null }))).statusCode).toBe(
        401
      );
      expect((await handler(makeEvent('/releases/r1/a.html'))).statusCode).toBe(
        404
      );
      expect((await handler(makeEvent('/_astro/chunk.js'))).uri).toBe(
        '/_astro/chunk.js'
      );
      expect(logs).toHaveLength(0);

      // Public route fails closed with 503 and logs kvs_init once
      const result = await handler(makeEvent('/'));
      expect(result).toEqual({
        statusCode: 503,
        statusDescription: 'Service Unavailable',
        headers: { 'cache-control': { value: 'no-store' } },
      });
      expect(logs).toEqual([['public_ssg_error:kvs_init']]);
    });

    test('handles invalid cf.kvs() handle return value with 503 and kvs_init log', async () => {
      for (const badHandle of [null, undefined, {}]) {
        const { handler, logs } = loadRoutingHarness(name, {
          enabled: false,
          kvsFactory: () => badHandle,
        });
        const result = await handler(makeEvent('/', { auth: null }));
        expect(result).toEqual({
          statusCode: 503,
          statusDescription: 'Service Unavailable',
          headers: { 'cache-control': { value: 'no-store' } },
        });
        expect(logs).toEqual([['public_ssg_error:kvs_init']]);
      }
    });

    test('catches guard-stage exceptions without bypassing auth (auth ON)', async () => {
      const { handler, logs } = loadRoutingHarness(name, { enabled: true });

      // Missing request object
      const noReq = await handler({});
      expect(noReq).toEqual({
        statusCode: 503,
        statusDescription: 'Service Unavailable',
        headers: { 'cache-control': { value: 'no-store' } },
      });

      // Missing headers object during auth check must fail closed, never pass through
      const noHeaders = await handler({ request: { uri: '/posts/example/' } });
      expect(noHeaders).toEqual({
        statusCode: 503,
        statusDescription: 'Service Unavailable',
        headers: { 'cache-control': { value: 'no-store' } },
      });

      expect(logs).toEqual([
        ['public_ssg_error:guard'],
        ['public_ssg_error:guard'],
      ]);
    });

    test('catches preprocess-stage exceptions when auth is OFF', async () => {
      const { handler, logs } = loadRoutingHarness(name, { enabled: false });

      // Missing headers fails on delete request.headers[...]
      const noHeaders = await handler({ request: { uri: '/' } });
      expect(noHeaders).toEqual({
        statusCode: 503,
        statusDescription: 'Service Unavailable',
        headers: { 'cache-control': { value: 'no-store' } },
      });

      // Non-string URI fails on uri.split('/')
      const badUri = await handler({ request: { uri: 12345, headers: {} } });
      expect(badUri).toEqual({
        statusCode: 503,
        statusDescription: 'Service Unavailable',
        headers: { 'cache-control': { value: 'no-store' } },
      });

      expect(logs).toEqual([
        ['public_ssg_error:preprocess'],
        ['public_ssg_error:preprocess'],
      ]);
    });

    test('classifies KVS read exceptions and invalid internal data as 503', async () => {
      const cases: Array<{
        label: string;
        get: (key: string) => Promise<unknown>;
        expectedLog: string;
      }> = [
        {
          label: 'activeRevision read error',
          get: async () => {
            throw new Error('DUMMY_REV_READ_ERR');
          },
          expectedLog: 'public_ssg_error:revision_get',
        },
        {
          label: 'invalid activeRevision traversal',
          get: async () => '../DUMMY_BAD_REV',
          expectedLog: 'public_ssg_error:revision_invalid',
        },
        {
          label: 'empty activeRevision',
          get: async () => '',
          expectedLog: 'public_ssg_error:revision_invalid',
        },
        {
          label: 'non-string activeRevision',
          get: async () => null,
          expectedLog: 'public_ssg_error:revision_invalid',
        },
        {
          label: 'missing route bucket error',
          get: async (key) => {
            if (key === 'activeRevision') return 'r200-current';
            throw new Error('DUMMY_BUCKET_MISSING');
          },
          expectedLog: 'public_ssg_error:route_get',
        },
        {
          label: 'malformed route bucket JSON',
          get: async (key) => {
            if (key === 'activeRevision') return 'r200-current';
            return '{DUMMY_BROKEN_JSON';
          },
          expectedLog: 'public_ssg_error:route_parse',
        },
        {
          label: 'non-array route bucket JSON object',
          get: async (key) => {
            if (key === 'activeRevision') return 'r200-current';
            return '{"secret":"DUMMY_NON_ARRAY"}';
          },
          expectedLog: 'public_ssg_error:route_invalid',
        },
        {
          label: 'non-array route bucket JSON null',
          get: async (key) => {
            if (key === 'activeRevision') return 'r200-current';
            return 'null';
          },
          expectedLog: 'public_ssg_error:route_invalid',
        },
      ];

      for (const item of cases) {
        const { handler, logs } = loadRoutingHarness(name, { get: item.get });
        const result = await handler(makeEvent('/'));
        expect(result, item.label).toEqual({
          statusCode: 503,
          statusDescription: 'Service Unavailable',
          headers: { 'cache-control': { value: 'no-store' } },
        });
        expect(logs, item.label).toEqual([[item.expectedLog]]);
      }
    });

    test('catches route_key exception when URI decode fails after preprocess', async () => {
      const { handler, logs } = loadRoutingHarness(name, { enabled: false });
      let reads = 0;
      const request: Record<string, unknown> = {
        method: 'GET',
        headers: {},
        cookies: {},
      };
      Object.defineProperty(request, 'uri', {
        enumerable: true,
        get: () => {
          reads++;
          return reads <= 2 ? '/index.html' : '/%E0%A4%A';
        },
        set: () => {},
      });
      const result = await handler({ request });
      expect(result).toEqual({
        statusCode: 503,
        statusDescription: 'Service Unavailable',
        headers: { 'cache-control': { value: 'no-store' } },
      });
      expect(logs).toEqual([['public_ssg_error:route_key']]);
    });

    test('catches route_apply exception when applying release URI throws', async () => {
      const { handler, logs } = loadRoutingHarness(name, { enabled: false });
      const request: Record<string, unknown> = {
        method: 'GET',
        headers: {},
        cookies: {},
      };
      Object.defineProperty(request, 'uri', {
        enumerable: true,
        get: () => '/index.html',
        set: () => {
          throw new Error('DUMMY_ROUTE_APPLY_ERR');
        },
      });
      const result = await handler({ request });
      expect(result).toEqual({
        statusCode: 503,
        statusDescription: 'Service Unavailable',
        headers: { 'cache-control': { value: 'no-store' } },
      });
      expect(logs).toEqual([['public_ssg_error:route_apply']]);
    });
  }
);

describe.each(['public_ssg', 'public_combined'] as const)(
  '%s safe-logs contract',
  (name) => {
    const dummySensitiveMarkers = [
      'DUMMY_SECRET_PATH_999',
      'DUMMY_QUERY_SECRET_888',
      'DUMMY_HEADER_SECRET_777',
      'DUMMY_COOKIE_SECRET_666',
      'DUMMY_KVS_VALUE_555',
      'DUMMY_RAW_EXCEPTION_444',
      SYNTHETIC_BASIC_CREDS,
      SYNTHETIC_BASIC_HEADER,
      SYNTHETIC_SESSION_TOKEN,
    ];

    test('emits at most 1 strictly fixed log string with zero input, KVS, or raw exception leakage', async () => {
      const scenarios: Array<{
        expected: string;
        options: HarnessOptions;
        event: unknown;
      }> = [
        {
          expected: 'public_ssg_error:kvs_init',
          options: {
            enabled: true,
            kvsFactory: () => {
              throw new Error('DUMMY_RAW_EXCEPTION_444');
            },
          },
          event: makeEvent('/DUMMY_SECRET_PATH_999', {
            querystring: { q: { value: 'DUMMY_QUERY_SECRET_888' } },
            extraHeaders: {
              'x-client-ip': { value: 'DUMMY_HEADER_SECRET_777' },
            },
            cookie: SYNTHETIC_SESSION_TOKEN,
          }),
        },
        {
          expected: 'public_ssg_error:guard',
          options: { enabled: true },
          event: {
            request: {
              uri: '/DUMMY_SECRET_PATH_999',
              querystring: { q: { value: 'DUMMY_QUERY_SECRET_888' } },
              cookies: {
                '__Host-dev-access': { value: 'DUMMY_COOKIE_SECRET_666' },
              },
            },
          },
        },
        {
          expected: 'public_ssg_error:preprocess',
          options: { enabled: false },
          event: {
            request: {
              uri: '/DUMMY_SECRET_PATH_999',
            },
          },
        },
        {
          expected: 'public_ssg_error:revision_get',
          options: {
            get: async () => {
              throw new Error('DUMMY_RAW_EXCEPTION_444');
            },
          },
          event: makeEvent('/DUMMY_SECRET_PATH_999', {
            querystring: { q: { value: 'DUMMY_QUERY_SECRET_888' } },
            extraHeaders: { 'x-trace': { value: 'DUMMY_HEADER_SECRET_777' } },
          }),
        },
        {
          expected: 'public_ssg_error:revision_invalid',
          options: {
            get: async () => 'DUMMY_KVS_VALUE_555',
          },
          event: makeEvent('/DUMMY_SECRET_PATH_999'),
        },
        {
          expected: 'public_ssg_error:route_get',
          options: {
            get: async (key) => {
              if (key === 'activeRevision') return 'r200-current';
              throw new Error('DUMMY_RAW_EXCEPTION_444');
            },
          },
          event: makeEvent('/DUMMY_SECRET_PATH_999'),
        },
        {
          expected: 'public_ssg_error:route_parse',
          options: {
            get: async (key) => {
              if (key === 'activeRevision') return 'r200-current';
              return 'DUMMY_KVS_VALUE_555{bad';
            },
          },
          event: makeEvent('/DUMMY_SECRET_PATH_999'),
        },
        {
          expected: 'public_ssg_error:route_invalid',
          options: {
            get: async (key) => {
              if (key === 'activeRevision') return 'r200-current';
              return JSON.stringify({ leak: 'DUMMY_KVS_VALUE_555' });
            },
          },
          event: makeEvent('/DUMMY_SECRET_PATH_999'),
        },
        {
          expected: 'public_ssg_error:route_key',
          options: { enabled: false },
          event: (() => {
            let reads = 0;
            const request: Record<string, unknown> = {
              method: 'GET',
              headers: {},
              cookies: {},
            };
            Object.defineProperty(request, 'uri', {
              enumerable: true,
              get: () => {
                reads++;
                return reads <= 2
                  ? '/DUMMY_SECRET_PATH_999.html'
                  : '/DUMMY_SECRET_PATH_999%E0%A4%A';
              },
              set: () => {},
            });
            return { request };
          })(),
        },
        {
          expected: 'public_ssg_error:route_apply',
          options: { enabled: false },
          event: (() => {
            const request: Record<string, unknown> = {
              method: 'GET',
              headers: {},
              cookies: {},
            };
            Object.defineProperty(request, 'uri', {
              enumerable: true,
              get: () => '/index.html',
              set: () => {
                throw new Error('DUMMY_RAW_EXCEPTION_444');
              },
            });
            return { request };
          })(),
        },
      ];

      for (const scenario of scenarios) {
        const { handler, logs } = loadRoutingHarness(name, scenario.options);
        const result = await handler(scenario.event);
        expect(result.statusCode).toBe(503);
        expect(result.headers['cache-control']).toEqual({ value: 'no-store' });

        // Exactly 1 call, 1 fixed string argument matching the allowlist
        expect(logs).toHaveLength(1);
        expect(logs[0]).toHaveLength(1);
        const entry = logs[0][0];
        expect(typeof entry).toBe('string');
        expect(ALLOWED_ERROR_LOGS.has(entry as string)).toBe(true);
        expect(entry).toBe(scenario.expected);

        const serialized = JSON.stringify(logs);
        for (const marker of dummySensitiveMarkers) {
          expect(serialized).not.toContain(marker);
        }
      }
    });

    test('never breaks 503 response when console.log throws or console is unavailable', async () => {
      const throwing = loadRoutingHarness(name, {
        get: async () => {
          throw new Error('DUMMY_RAW_EXCEPTION_444');
        },
        logImpl: () => {
          throw new Error('DUMMY_LOGGER_FAILURE');
        },
      });
      expect(throwing.consoleType).toBe('object');
      expect(await throwing.handler(makeEvent('/'))).toEqual({
        statusCode: 503,
        statusDescription: 'Service Unavailable',
        headers: { 'cache-control': { value: 'no-store' } },
      });
      expect(throwing.logs).toHaveLength(1);

      const noConsole = loadRoutingHarness(name, {
        omitConsole: true,
        get: async () => {
          throw new Error('DUMMY_RAW_EXCEPTION_444');
        },
      });
      expect(noConsole.consoleType).toBe('undefined');
      expect(noConsole.consoleValue).toBeUndefined();
      expect(await noConsole.handler(makeEvent('/'))).toEqual({
        statusCode: 503,
        statusDescription: 'Service Unavailable',
        headers: { 'cache-control': { value: 'no-store' } },
      });
      expect(noConsole.logs).toHaveLength(0);
    });
  }
);

describe('public_response and scanner regression checks', () => {
  test('converts only internally marked 200 responses and preserves compressed body', () => {
    const code = readFileSync(PUBLIC_RESPONSE_URL, 'utf8');
    const handler = new Function(`${code}; return publicResponse;`)();
    const response: Record<string, any> = {
      statusCode: 200,
      headers: { 'content-encoding': { value: 'br' }, etag: { value: 'x' } },
      body: 'unchanged',
    };
    expect(
      handler({
        request: { headers: { 'x-blog-public-not-found': { value: '1' } } },
        response,
      })
    ).toMatchObject({
      statusCode: 404,
      body: 'unchanged',
      headers: {
        'content-encoding': { value: 'br' },
        'cache-control': { value: 'no-store' },
      },
    });
    expect(response.headers.etag).toBeUndefined();
    for (const statusCode of [200, 304, 403, 404, 500]) {
      const unmodified = { statusCode, headers: {} };
      expect(
        handler({ request: { headers: {} }, response: unmodified }).statusCode
      ).toBe(statusCode);
    }
  });

  test.each([
    '/.env',
    '/.git/config',
    '/api/%252eenv',
    '/wp-admin/',
    '/.aws/credentials',
  ])(
    'rejects scanner target %s before KVS or origins silently',
    async (uri) => {
      const { handler, logs } = loadRoutingHarness('public_ssg');
      expect((await handler(makeEvent(uri, { auth: null }))).statusCode).toBe(
        404
      );
      expect(logs).toHaveLength(0);
    }
  );
});

describe('synthesized CloudFront Function UTF-8 byte size', () => {
  test.each(['public_ssg', 'public_combined'] as const)(
    '%s stays within the 10240-byte CloudFront Function limit without stripping code',
    (name) => {
      const prdSource = renderFunctionSource(name, {
        enabled: false,
        basicCreds: ':',
        sessionToken: '',
      });
      const devSource = renderFunctionSource(name, {
        enabled: true,
        basicCreds: 'u'.repeat(32) + ':' + 'p'.repeat(64),
        sessionToken: SYNTHETIC_SESSION_TOKEN,
      });
      for (const source of [prdSource, devSource]) {
        expect(source).toContain("import cf from 'cloudfront';");
        expect(source).toContain('cf.kvs()');
        expect(source).toContain('function guardRequest(request)');
        expect(source).not.toContain('${local.viewer_guard}');
        expect(source).not.toContain('${enabled}');
        expect(source).not.toContain('${basic_auth}');
        expect(source).not.toContain('${session_token}');
        expect(Buffer.byteLength(source, 'utf8')).toBeLessThanOrEqual(
          CLOUDFRONT_FUNCTION_MAX_BYTES
        );
      }
    }
  );
});
