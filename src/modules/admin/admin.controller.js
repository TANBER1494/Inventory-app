import { asyncHandler } from '../../shared/utils/asyncHandler.js';
import * as adminService from './admin.service.js';

export const listPendingReviews = asyncHandler(async (req, res) => {
  const result = await adminService.listPendingReviews(req.query);

  res.status(200).json({
    success: true,
    data: result,
    message: 'Pending reviews fetched successfully',
  });
});

export const approvePendingReview = asyncHandler(async (req, res) => {
  const result = await adminService.approvePendingReview(req.params.id, req.body, req.user._id);

  res.status(200).json({
    success: true,
    data: result,
    message: 'Pending review approved successfully',
  });
});

export const rejectPendingReview = asyncHandler(async (req, res) => {
  const review = await adminService.rejectPendingReview(req.params.id, req.user._id, req.body);

  res.status(200).json({
    success: true,
    data: review,
    message: 'Pending review rejected successfully',
  });
});

export const broadcastCatalogUpdate = asyncHandler(async (req, res) => {
  const result = await adminService.broadcastCatalogUpdate(req.body);

  res.status(200).json({
    success: true,
    data: result,
    message: result.simulated
      ? 'Catalog update broadcast simulated (Firebase credentials not configured)'
      : 'Catalog update broadcast sent successfully',
  });
});
