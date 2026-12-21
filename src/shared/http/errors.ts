import type {
  ErrorRequestHandler,
  NextFunction,
  RequestHandler,
} from "express";
import type { Logger } from "pino";

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const notFoundHandler: RequestHandler = (request, _response, next) => {
  next(
    new AppError(
      404,
      "NOT_FOUND",
      `Route ${request.method} ${request.path} was not found`,
    ),
  );
};

export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, request, response, next: NextFunction) => {
    void next;
    const requestId = request.id;
    if (error instanceof AppError) {
      response.status(error.statusCode).json({
        error: {
          code: error.code,
          message: error.message,
          request_id: requestId,
        },
      });
      return;
    }

    if (error instanceof SyntaxError && "body" in error) {
      response.status(400).json({
        error: {
          code: "INVALID_JSON",
          message: "Request body must be valid JSON",
          request_id: requestId,
        },
      });
      return;
    }

    if (
      error instanceof Error &&
      "type" in error &&
      error.type === "entity.too.large"
    ) {
      response.status(413).json({
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body exceeds the allowed size",
          request_id: requestId,
        },
      });
      return;
    }

    logger.error(
      { err: error, request_id: requestId, outcome: "error" },
      "unhandled request error",
    );
    response.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message: "An unexpected error occurred",
        request_id: requestId,
      },
    });
  };
}
