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

export const listStores = asyncHandler(async (req, res) => {
  const result = await adminService.listStores(req.query);

  res.status(200).json({
    success: true,
    data: result,
    message: 'Stores fetched successfully',
  });
});

export const updateStoreStatus = asyncHandler(async (req, res) => {
  const store = await adminService.updateStoreStatus(req.params.id, req.body, req.user._id);

  res.status(200).json({
    success: true,
    data: store,
    message: store.isActive
      ? 'Store account activated successfully'
      : 'Store account suspended successfully',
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

export const bulkApprovePendingReviews = asyncHandler(async (req, res) => {
  const result = await adminService.bulkApprovePendingReviews(req.body.reviewIds, req.user._id);

  res.status(200).json({
    success: true,
    data: result,
    message: `Bulk approved ${result.approvedCount} pending review(s) successfully`,
  });
});

export const bulkRejectPendingReviews = asyncHandler(async (req, res) => {
  const result = await adminService.bulkRejectPendingReviews(
    req.body.reviewIds,
    req.user.id,
    req.body.reason
  );

  res.status(200).json({
    success: true,
    data: result,
    message: `Bulk rejected ${result.rejectedCount} pending review(s) successfully`,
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
  const result = await adminService.broadcastCatalogUpdate(req.body, req.user._id);

  res.status(200).json({
    success: true,
    data: result,
    message: result.simulated
      ? 'Broadcast saved and FCM push simulated (Firebase credentials not configured)'
      : 'Broadcast saved and push notification sent successfully',
  });
});
