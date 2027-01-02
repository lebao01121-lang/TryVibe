import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { createApiErrorResponse, ErrorCode } from '@atelier/contracts';
import {
  createLogger,
  getOrCreateCorrelationId,
  mapHttpStatusToErrorCode,
  type HeaderBag,
} from '@atelier/observability';
import type { Request, Response } from 'express';
import { SERVICE_NAME } from '../config/env';

@Catch()
export class NotifyHttpExceptionFilter implements ExceptionFilter {
  private readonly logger = createLogger(SERVICE_NAME);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code: ErrorCode = ErrorCode.INTERNAL_ERROR;
    let message = 'Internal notify-review service error';
    let details: Record<string, unknown> | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      code = mapHttpStatusToErrorCode(status);
      const body = exception.getResponse();

      if (typeof body === 'string') {
        message = body;
      } else if (body && typeof body === 'object') {
        const rec = body as Record<string, unknown>;
        if (
          typeof rec.code === 'string' &&
          (Object.values(ErrorCode) as string[]).includes(rec.code)
        ) {
          code = rec.code as ErrorCode;
        }
        if (typeof rec.message === 'string') {
          message = rec.message;
        } else if (Array.isArray(rec.message)) {
          message = rec.message.join('; ');
        }
        if (rec.details && typeof rec.details === 'object') {
          details = rec.details as Record<string, unknown>;
        }
      }
    } else if (exception instanceof Error) {
      // Never expose raw DB/SQL/internal runtime errors on HTTP 500 responses
      this.logger.error(
        {
          correlationId,
          method: req.method,
          path: req.originalUrl ?? req.url,
          errName: exception.name,
          errMessage: exception.message,
        },
        'Unhandled exception in notify-review service',
      );
      message = 'Internal notify-review service error';
    } else {
      this.logger.error(
        {
          correlationId,
          method: req.method,
          path: req.originalUrl ?? req.url,
          err: String(exception),
        },
        'Unhandled non-Error exception in notify-review service',
      );
      message = 'Internal notify-review service error';
    }

    res.status(status).json(
      createApiErrorResponse(code, message, details, {
        correlationId,
        service: SERVICE_NAME,
      }),
    );
  }
}
