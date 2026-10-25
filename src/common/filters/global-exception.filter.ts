import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from "@nestjs/common";
import { FastifyReply, FastifyRequest } from "fastify";

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  constructor(private readonly isProduction = process.env.NODE_ENV === "production") {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<FastifyReply>();
    const request = ctx.getRequest<FastifyRequest>();

    // Fastify rejects invalid/oversized bodies before Nest DTO validation.
    // Only recognize documented parser code/status pairs, never arbitrary statusCode.
    const parserError = exception as { code?: unknown; statusCode?: unknown } | null;
    const parserStatuses: Record<string, number> = {
      FST_ERR_CTP_BODY_TOO_LARGE: 413,
      FST_ERR_CTP_INVALID_MEDIA_TYPE: 415,
      FST_ERR_CTP_EMPTY_JSON_BODY: 400,
      FST_ERR_CTP_INVALID_JSON_BODY: 400,
      FST_ERR_CTP_INVALID_CONTENT_LENGTH: 400,
    };
    const parserStatus =
      parserError &&
      typeof parserError.code === "string" &&
      parserStatuses[parserError.code] === parserError.statusCode
        ? parserStatuses[parserError.code]
        : undefined;
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : (parserStatus ?? HttpStatus.INTERNAL_SERVER_ERROR);

    const body =
      this.isProduction && status >= 500
        ? { statusCode: status, message: "Internal server error" }
        : exception instanceof HttpException
          ? exception.getResponse()
          : parserStatus
            ? {
                statusCode: status,
                message:
                  status === 413
                    ? "Request body too large"
                    : status === 415
                      ? "Unsupported media type"
                      : "Malformed request body",
              }
            : { statusCode: status, message: "Internal server error" };

    if (status >= 500) {
      this.logger.error(
        `${request.method} ${request.url} -> ${status}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    void response
      .status(status)
      .send(typeof body === "string" ? { statusCode: status, message: body } : body);
  }
}
