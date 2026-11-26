import { Router } from 'express';
import { auth } from '../../shared/middlewares/auth.js';
import { requireRole } from '../../shared/middlewares/rbac.js';
import { validate } from '../../shared/middlewares/validate.js';
import * as catalogController from './catalog.controller.js';
import {
  createMasterProductSchema,
  listMasterProductsSchema,
  updateMasterProductSchema,
} from './catalog.validation.js';

const router = Router();

router.post(
  '/master',
  auth,
  requireRole('ADMIN'),
  validate(createMasterProductSchema),
  catalogController.createMasterProduct
);

router.patch(
  '/master/:id',
  auth,
  requireRole('ADMIN'),
  validate(updateMasterProductSchema),
  catalogController.updateMasterProduct
);

router.get(
  '/master',
  auth,
  validate(listMasterProductsSchema),
  catalogController.listMasterProducts
);

export default router;
