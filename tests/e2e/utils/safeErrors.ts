/**
 * 実環境 E2E の後処理・掃除 CLI が外に出すエラーを「許可した情報だけ」に限定する。
 *
 * Playwright の APIRequestContext の例外は呼び出しログに送信ヘッダー
 * (Authorization: Bearer、Cookie) を含む。ログイン操作の例外も URL や入力値を
 * 含みうる。元の例外・cause・応答本文・ヘッダー・クエリは保持も転記もせず、
 * 段階・メソッド・パス・HTTP 状態だけで新しい例外を作る。
 */

export type SafeErrorKind =
  | 'network' // 送信後に結果が分からない (切断・タイムアウト等)
  | 'refused' // 送信前に拒否した (オリジン不一致・読み取り専用等)
  | 'http' // 想定外の HTTP 状態
  | 'invalid-response' // 応答の形式・内容が契約に合わない
  | 'auth' // ログイン・認証状態の取得に失敗
  | 'config'; // 設定不足・不正

export class SafeE2EError extends Error {
  readonly kind: SafeErrorKind;

  constructor(kind: SafeErrorKind, message: string) {
    super(message);
    this.name = 'SafeE2EError';
    this.kind = kind;
  }
}

/** URL からクエリ・フラグメントを落としたパスだけを返す (ログ用) */
export function safePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '(invalid url)';
  }
}

/**
 * 任意の例外を、外に出してよいメッセージに変換する。SafeE2EError 以外の
 * 内容 (メッセージ・スタック・cause) は一切使わない。
 */
export function toSafeMessage(error: unknown): string {
  if (error instanceof SafeE2EError) return error.message;
  if (error instanceof Error && error.name === 'CleanupGuardError') {
    return error.message; // cleanupGuard.ts: 入力 URL と既知ホスト名だけで作る
  }
  return 'unexpected error (details suppressed to avoid leaking credentials)';
}

/** 実行時に分かっている秘密値。短すぎる値は誤置換を避けるため使わない。 */
export function secretValuesFromEnv(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const values = [
    env.TEST_ADMIN_EMAIL,
    env.TEST_ADMIN_PASSWORD,
    env.DEV_BASIC_AUTH_USERNAME,
    env.DEV_BASIC_AUTH_PASSWORD,
  ];
  if (env.DEV_BASIC_AUTH_USERNAME && env.DEV_BASIC_AUTH_PASSWORD) {
    values.push(
      Buffer.from(
        `${env.DEV_BASIC_AUTH_USERNAME}:${env.DEV_BASIC_AUTH_PASSWORD}`
      ).toString('base64')
    );
  }
  return values.filter((v): v is string => !!v && v.length >= 4);
}

const REDACTED = '[REDACTED]';

/**
 * テキスト中の認証情報を伏せる。既知の値に加え、値が分からないもの
 * (ID トークン・DEV ゲート Cookie) は形で伏せる。
 */
export function redactSecrets(text: string, secrets: string[] = []): string {
  let out = text;
  for (const value of [...secrets].sort((a, b) => b.length - a.length)) {
    out = out.split(value).join(REDACTED);
  }
  return out
    .replace(/\b(Bearer|Basic)\s+[^\s'",;)\]}]+/gi, `$1 ${REDACTED}`)
    .replace(/(__Host-dev-access)\s*=\s*[^;\s'",)\]}]+/g, `$1=${REDACTED}`)
    .replace(
      /\b(authorization|cookie|set-cookie|x-api-key)(["']?\s*[:=]\s*)[^\n]*/gi,
      `$1$2${REDACTED}`
    )
    .replace(
      /(auth_session_token)(["']?\s*[:=,]\s*)[^\s,)}\]]+/g,
      `$1$2${REDACTED}`
    );
}
