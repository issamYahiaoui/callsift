// zValidator with the API's error envelope: a request that fails its Zod schema
// gets a 400 { error: { code: "bad_request", message } } and never reaches a service.
import { zValidator } from "@hono/zod-validator";
import type { ValidationTargets } from "hono";
import type { z } from "zod";
import { jsonError } from "./http-errors";

export const validate = <T extends z.ZodType, Target extends keyof ValidationTargets>(
  target: Target,
  schema: T,
) =>
  zValidator(target, schema, (result, c) => {
    if (!result.success) {
      const issue = result.error.issues[0];
      const where = issue?.path.join(".") || target;
      return jsonError(c, 400, "bad_request", `Invalid ${where}: ${issue?.message ?? "invalid"}`);
    }
  });
