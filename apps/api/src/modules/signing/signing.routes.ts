import { Router } from "express";
import { z } from "zod";
import { validate } from "../../middleware/validate";
import { sanitizeFilename, sendPdfAttachment } from "../../middleware/pdf-response";
import { SigningService } from "./signing.service";
import { DECLINE_REASON_MAX_LENGTH } from "@axa-sign/shared";

const router = Router();
const service = new SigningService();

const AuthenticateSchema = z.object({
  token: z.string(),
});

const SignSchema = z.object({
  token: z.string(),
  type: z.enum(["DRAWN", "TYPED", "UPLOADED"]),
  imageData: z.string().optional(),
  fieldX: z.number().optional(),
  fieldY: z.number().optional(),
  page: z.number().int().min(1).optional(),
});

const DeclineSchema = z.object({
  reason: z.string().trim().min(1).max(DECLINE_REASON_MAX_LENGTH),
});

router.get("/session/:token", async (req, res, next) => {
  try {
    const session = await service.getSession(req.params.token);
    res.json(session);
  } catch (error) {
    next(error);
  }
});

router.get("/session/:token/document", async (req, res, next) => {
  try {
    const { buffer, document } = await service.getDocument(req.params.token as string);
    res.setHeader("Content-Type", document.mimeType || "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${sanitizeFilename(document.name)}"`);
    res.setHeader("Content-Length", buffer.length);
    res.send(buffer);
  } catch (error) {
    next(error);
  }
});

router.get("/session/:token/download", async (req, res, next) => {
  try {
    const { buffer, title } = await service.downloadSigned(req.params.token);
    sendPdfAttachment(res, buffer, `${title}.pdf`);
  } catch (error) {
    next(error);
  }
});

router.post("/session/:token/consent", async (req, res, next) => {
  try {
    const consent = await service.recordConsent(
      req.params.token,
      req.ip,
      req.headers["user-agent"]
    );
    res.json(consent);
  } catch (error) {
    next(error);
  }
});

router.post("/session/authenticate", validate(AuthenticateSchema), async (req, res, next) => {
  try {
    const session = await service.authenticate(
      req.body.token,
      req.ip,
      req.headers["user-agent"]
    );
    res.json(session);
  } catch (error) {
    next(error);
  }
});

router.post("/session/:token/decline", validate(DeclineSchema), async (req, res, next) => {
  try {
    const result = await service.decline(req.params.token as string, req.body.reason);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.post("/sign", validate(SignSchema), async (req, res, next) => {
  try {
    const signature = await service.sign(req.body.token, {
      type: req.body.type,
      imageData: req.body.imageData,
      fieldX: req.body.fieldX,
      fieldY: req.body.fieldY,
      page: req.body.page,
    });
    res.json(signature);
  } catch (error) {
    next(error);
  }
});

export { router as signingRoutes };
