import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const DEFAULT_SLOW_REQUEST_MS = 1500;

/** 0 desliga o registro; valor ausente ou inválido usa o padrão. */
export function slowRequestThresholdMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SLOW_REQUEST_LOG_MS?.trim();
  if (!raw || !/^\d{1,6}$/.test(raw)) return DEFAULT_SLOW_REQUEST_MS;
  return Number(raw);
}

/** Reaproveita o identificador do chamador somente se for um token opaco e curto. */
export function resolveRequestId(header: string | string[] | undefined): string {
  return typeof header === 'string' && REQUEST_ID_PATTERN.test(header) ? header : randomUUID();
}

interface TelemetryOptions {
  slowMs?: number;
  logger?: Pick<Logger, 'warn'>;
  now?: () => number;
}

/**
 * Correlação e tempo de resposta por requisição.
 *
 * - `X-Request-Id`: devolvido em toda resposta (o do chamador, se válido; senão um novo), para
 *   cruzar o registro do consumidor (ex.: MsgDesk) com o do Canfy.
 * - `Server-Timing: app;dur=<ms>`: somente na API de integração (autenticada), para o consumidor
 *   separar tempo de rede de tempo de servidor.
 * - Requisição lenta: uma linha de aviso com método, ROTA (o padrão, ex.: `/api/charges/:id`,
 *   nunca a URL — que pode conter tokens de checkout ou identificadores), status e duração.
 *   Nada de corpo, parâmetros, cabeçalhos ou dados pessoais.
 */
export function requestTelemetry(options: TelemetryOptions = {}) {
  const slowMs = options.slowMs ?? slowRequestThresholdMs();
  const logger = options.logger ?? new Logger('SlowRequest');
  const now = options.now ?? (() => performance.now());

  return (req: Request, res: Response, next: NextFunction) => {
    const startedAt = now();
    const requestId = resolveRequestId(req.headers['x-request-id']);
    (req as Request & { requestId?: string }).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    if ((req.originalUrl ?? req.url ?? '').startsWith('/api/integrations/')) {
      const writeHead = res.writeHead;
      res.writeHead = function patchedWriteHead(this: Response, ...args: unknown[]) {
        if (!res.headersSent) {
          res.setHeader('Server-Timing', 'app;dur=' + (now() - startedAt).toFixed(1));
        }
        return (writeHead as (...a: unknown[]) => Response).apply(this, args);
      } as typeof res.writeHead;
    }

    if (slowMs > 0) {
      res.on('finish', () => {
        const durationMs = now() - startedAt;
        if (durationMs < slowMs) return;
        const routePath = (req as Request & { route?: { path?: unknown } }).route?.path;
        const route = typeof routePath === 'string' ? routePath : 'rota-não-mapeada';
        logger.warn(
          `requisição lenta method=${req.method} route=${route} status=${res.statusCode} ` +
            `duration_ms=${Math.round(durationMs)} request_id=${requestId}`,
        );
      });
    }
    next();
  };
}
