import { z } from 'zod';
import { objectIdSchema } from '../../shared/utils/validation.js';

export const listNotificationsSchema = {
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }),
};

export const notificationIdParamSchema = {
  params: z.object({
    id: objectIdSchema,
  }),
};
