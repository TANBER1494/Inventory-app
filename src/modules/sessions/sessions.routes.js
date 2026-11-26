import { Router } from 'express';
import { auth } from '../../shared/middlewares/auth.js';
import { validate } from '../../shared/middlewares/validate.js';
import * as sessionsController from './sessions.controller.js';
import {
  finalizeSessionSchema,
  listSessionsSchema,
  sessionIdParamSchema,
} from './sessions.validation.js';

const router = Router();

router.use(auth);

router.post('/finalize', validate(finalizeSessionSchema), sessionsController.finalizeSession);
router.get('/', validate(listSessionsSchema), sessionsController.listSessions);
router.get('/:id', validate(sessionIdParamSchema), sessionsController.getSessionById);

export default router;
