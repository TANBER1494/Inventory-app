import { Router } from 'express';
import { auth } from '../../shared/middlewares/auth.js';
import { requireRole } from '../../shared/middlewares/rbac.js';
import { validate } from '../../shared/middlewares/validate.js';
import * as adminController from './admin.controller.js';
import {
  approveReviewSchema,
  broadcastUpdateSchema,
  bulkApproveReviewsSchema,
  bulkRejectReviewsSchema,
  listPendingReviewsSchema,
  listStoresSchema,
  rejectReviewSchema,
  updateStoreStatusSchema,
} from './admin.validation.js';

const router = Router();

router.use(auth, requireRole('ADMIN'));

router.get(
  '/stores',
  validate(listStoresSchema),
  adminController.listStores
);

router.patch(
  '/stores/:id/status',
  validate(updateStoreStatusSchema),
  adminController.updateStoreStatus
);

router.get(
  '/pending-reviews',
  validate(listPendingReviewsSchema),
  adminController.listPendingReviews
);

router.post(
  '/pending-reviews/bulk-approve',
  validate(bulkApproveReviewsSchema),
  adminController.bulkApprovePendingReviews
);

router.post(
  '/pending-reviews/bulk-reject',
  validate(bulkRejectReviewsSchema),
  adminController.bulkRejectPendingReviews
);

router.post(
  '/pending-reviews/:id/approve',
  validate(approveReviewSchema),
  adminController.approvePendingReview
);

router.post(
  '/pending-reviews/:id/reject',
  validate(rejectReviewSchema),
  adminController.rejectPendingReview
);

router.post(
  '/broadcast-update',
  validate(broadcastUpdateSchema),
  adminController.broadcastCatalogUpdate
);

export default router;
