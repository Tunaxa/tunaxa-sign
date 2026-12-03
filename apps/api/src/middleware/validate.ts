import type { Request, Response, NextFunction } from "express";
import type { ZodSchema } from "zod";
import { ValidationError } from "@axa-sign/shared";

export function validate(schema: ZodSchema, source: "body" | "query" | "params" = "body") {
  return (req: Request, _res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req[source]);
    if (!parsed.success) {
      const errors: Record<string, string[]> = {};
      parsed.error.errors.forEach((e) => {
        const path = e.path.join(".");
        if (!errors[path]) errors[path] = [];
        errors[path].push(e.message);
      });
      return next(new ValidationError(errors));
    }

    const data = parsed.data;
    if (source === "query") {
      Object.defineProperty(req, "query", {
        value: data,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } else {
      req[source] = data;
    }
    next();
  };
}
