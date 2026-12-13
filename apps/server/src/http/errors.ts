import type { FastifyError, FastifyInstance } from 'fastify';
import { ActionError, CreateLimitError } from '@serial/core/runner/actions';
import { NotFoundError } from '@serial/core/db/repos/episodes';
import { IllegalTransition } from '@serial/core/state/errors';

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly headers: Record<string, string> = {},
    /** Extra numeric fields of the error body (limits: `limit`, `retryAfterSec`). */
    public readonly extra: Record<string, number> = {},
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

const ACTION_STATUS: Record<ActionError['code'], number> = {
  not_found: 404,
  illegal_state: 409,
  queue_full: 409,
  over_cap: 409,
  not_acknowledged: 400,
  try_later: 503,
};

/** Uniform error format: { error: { code, message } }. */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | Error, req, reply) => {
    if (err instanceof HttpError) {
      reply.headers(err.headers);
      return reply.status(err.statusCode).send({ error: { ...err.extra, code: err.code, message: err.message } });
    }
    if (err instanceof CreateLimitError) {
      reply.header('Retry-After', String(err.retryAfterSec));
      return reply.status(429).send({
        error: { code: `create_limit_${err.scope}`, message: err.message, limit: err.limit, retryAfterSec: err.retryAfterSec },
      });
    }
    if (err instanceof ActionError) {
      return reply.status(ACTION_STATUS[err.code]).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof IllegalTransition) {
      return reply.status(409).send({ error: { code: 'illegal_state', message: err.message } });
    }
    if (err instanceof NotFoundError) {
      return reply.status(404).send({ error: { code: 'not_found', message: err.message } });
    }
    const fe = err as FastifyError;
    if (fe.validation || (fe.statusCode && fe.statusCode >= 400 && fe.statusCode < 500)) {
      return reply
        .status(fe.statusCode ?? 400)
        .send({ error: { code: fe.code ?? 'bad_request', message: fe.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'internal', message: 'Internal error.' } });
  });
}
