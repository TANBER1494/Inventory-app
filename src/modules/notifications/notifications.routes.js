import { Router } from 'express';
import { auth } from '../../shared/middlewares/auth.js';
import { validate } from '../../shared/middlewares/validate.js';
import * as notificationsController from './notifications.controller.js';
import { listNotificationsSchema, notificationIdParamSchema } from './notifications.validation.js';

const router = Router();

router.use(auth);

router.get('/', validate(listNotificationsSchema), notificationsController.listNotifications);
router.patch('/read-all', notificationsController.markAllAsRead);
router.patch(
  '/:id/read',
  validate(notificationIdParamSchema),
  notificationsController.markAsRead
);

export default router;
