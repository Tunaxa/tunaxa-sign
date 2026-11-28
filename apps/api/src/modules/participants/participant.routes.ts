import { Router } from "express";
import { AddParticipantSchema, UpdateParticipantSchema } from "@axa-sign/domain";
import { validate } from "../../middleware/validate";
import { requireOrganization } from "../../middleware/require-org";
import { ParticipantService } from "./participant.service";

const service = new ParticipantService();

const router = Router();
router.use(requireOrganization);

router.get("/:id/participants", async (req, res, next) => {
  try {
    const participants = await service.list(
      req.user!.organizationId,
      req.params.id as string
    );
    res.json(participants);
  } catch (error) {
    next(error);
  }
});

router.post("/:id/participants", validate(AddParticipantSchema), async (req, res, next) => {
  try {
    const participant = await service.add(
      req.user!.organizationId,
      req.params.id as string,
      req.body
    );
    res.status(201).json(participant);
  } catch (error) {
    next(error);
  }
});

router.patch("/:id/participants/:participantId", validate(UpdateParticipantSchema), async (req, res, next) => {
  try {
    const participant = await service.update(
      req.user!.organizationId,
      req.params.participantId as string,
      req.body,
      req.params.id as string
    );
    res.json(participant);
  } catch (error) {
    next(error);
  }
});

router.delete("/:id/participants/:participantId", async (req, res, next) => {
  try {
    await service.remove(
      req.user!.organizationId,
      req.params.participantId as string,
      req.params.id as string
    );
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

// TODO(TUN2-16): remove this alias after apps/web switches PATCH/DELETE to
// /contracts/:id/participants/:participantId (used at
// origin/frontend_ala:apps/web/src/hooks/use-contracts.ts:185 and :198).
const legacyRouter = Router();
legacyRouter.use(requireOrganization);

legacyRouter.patch("/:id", validate(UpdateParticipantSchema), async (req, res, next) => {
  try {
    const participant = await service.update(
      req.user!.organizationId,
      req.params.id as string,
      req.body
    );
    res.json(participant);
  } catch (error) {
    next(error);
  }
});

legacyRouter.delete("/:id", async (req, res, next) => {
  try {
    await service.remove(req.user!.organizationId, req.params.id as string);
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

export { router as participantRoutes, legacyRouter as participantLegacyRoutes };
