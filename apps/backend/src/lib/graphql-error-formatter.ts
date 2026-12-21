type LogLike = {
  info: (obj: unknown, msg?: string) => void;
};

type FormatterContext = {
  reply?: { log?: LogLike };
  app?: { log?: LogLike };
};

import { TOO_MANY_LOGIN_ATTEMPTS_MESSAGE } from './login-rate-limit.js';

const PUBLIC_AUTH_ERROR_MESSAGES = new Set([
  'Invalid credentials',
  'Admin already exists. Please login.',
  TOO_MANY_LOGIN_ATTEMPTS_MESSAGE,
]);

export function toPublicAuthError(err: unknown): Error {
  if (err instanceof Error && PUBLIC_AUTH_ERROR_MESSAGES.has(err.message)) {
    return err;
  }
  return new Error('Authentication failed');
}

function asErrorObject(error: unknown): {
  message?: unknown;
  toJSON?: () => unknown;
  originalError?: { errors?: unknown[] };
} {
  return error && typeof error === 'object' ? error : {};
}

function toPublicGraphQLError(error: unknown): { message: string } {
  const obj = asErrorObject(error);
  const json = typeof obj.toJSON === 'function' ? obj.toJSON() : error;
  const fromJson =
    json && typeof json === 'object' && 'message' in json
      ? (json as { message?: unknown }).message
      : undefined;
  const message =
    typeof fromJson === 'string' && fromJson.trim() !== ''
      ? fromJson
      : (typeof obj.message === 'string' && obj.message.trim() !== ''
        ? obj.message
        : 'An error occurred');
  return { message };
}

function flattenErrors(errors: readonly unknown[]): unknown[] {
  return errors.flatMap((error) => {
    const nested = asErrorObject(error).originalError?.errors;
    if (Array.isArray(nested)) return nested;
    return [error];
  });
}

export function graphqlErrorFormatter(
  execution: { data?: unknown; errors: readonly unknown[]; statusCode?: number },
  ctx: FormatterContext,
) {
  const log = ctx.reply?.log ?? ctx.app?.log;
  for (const error of execution.errors) {
    const obj = asErrorObject(error);
    log?.info({ err: error }, typeof obj.message === 'string' ? obj.message : undefined);
  }

  return {
    statusCode: execution.data ? 200 : (execution.statusCode || 200),
    response: {
      data: execution.data ?? null,
      errors: flattenErrors(execution.errors).map(toPublicGraphQLError),
    },
  };
}
