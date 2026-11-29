import type { Request, Response, NextFunction } from "express";
import multer from "multer";
import { AppError, ConflictError, ValidationError } from "@axa-sign/shared";

function isVersionConflict(err: Error) {
  const candidate = err as Error & {
    code?: unknown;
    meta?: { target?: unknown };
  };
  if (candidate.code !== "P2002") return false;

  const target = candidate.meta?.target;
  if (Array.isArray(target)) {
    return (
      target.includes("version") &&
      (target.includes("contractId") || target.includes("templateId"))
    );
  }
  if (typeof target !== "string") return false;
  return /(contract_versions|template_versions).*version/i.test(target);
}

export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction
) {
  if (isVersionConflict(err)) {
    const conflict = new ConflictError("Version conflict; retry with the latest version");
    return res.status(conflict.statusCode).json({
      error: conflict.message,
      code: conflict.code,
    });
  }

  console.error("[Error]", err);

  if (err instanceof ValidationError) {
    return res.status(400).json({
      error: err.message,
      code: err.code,
      details: err.errors,
    });
  }

  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
    });
  }

  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({
      error: "File exceeds maximum allowed size",
      code: "PAYLOAD_TOO_LARGE",
    });
  }

  return res.status(500).json({
    error: "Internal server error",
    code: "INTERNAL_ERROR",
  });
}

export function notFoundHandler(req: Request, res: Response) {
  res.status(404).json({
    error: `Route ${req.method} ${req.path} not found`,
    code: "NOT_FOUND",
  });
}
