import {
  Catch,
  HttpException,
  HttpStatus,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { createApiErrorResponse, ErrorCode } from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  type HeaderBag,
  type Logger,
} from '@atelier/observability';

@Catch()
export class BffGlobalExceptionFilter implements ExceptionFilter {
  constructor(
    private readonly serviceName: string,
    private readonly isProd: boolean,
    private readonly logger?: Logger,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();
    if (res.headersSent) return;

    const correlationId = getOrCreateCorrelationId(
      (req?.headers ?? {}) as HeaderBag,
    );

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      if (status >= 500 && this.isProd) {
        const isStructuredEnvelope =
          typeof body === 'object' && body !== null && 'error' in body;
        if (!isStructuredEnvelope) {
          res.status(status).json(
            createApiErrorResponse(
              ErrorCode.INTERNAL_ERROR,
              'Đã xảy ra lỗi hệ thống nội bộ. Vui lòng thử lại sau.',
              undefined,
              { correlationId, service: this.serviceName },
            ),
          );
          return;
        }
      }
      res.status(status).send(body);
      return;
    }

    this.logger?.error(
      { err: exception, correlationId, path: req?.originalUrl ?? req?.url },
      'Unhandled BFF exception caught by BffGlobalExceptionFilter',
    );
    const message =
      !this.isProd && exception instanceof Error
        ? exception.message
        : 'Đã xảy ra lỗi hệ thống nội bộ. Vui lòng thử lại sau.';
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json(
      createApiErrorResponse(ErrorCode.INTERNAL_ERROR, message, undefined, {
        correlationId,
        service: this.serviceName,
      }),
    );
  }
}
