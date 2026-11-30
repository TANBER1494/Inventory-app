import { asyncHandler } from '../../shared/utils/asyncHandler.js';
import * as notificationsService from './notifications.service.js';

export const listNotifications = asyncHandler(async (req, res) => {
  const result = await notificationsService.listUserNotifications(req.user.id, req.query, {
    userRole: req.user.role,
  });

  res.status(200).json({
    success: true,
    data: result,
    message: 'Notifications fetched successfully',
  });
});

export const markAsRead = asyncHandler(async (req, res) => {
  const notification = await notificationsService.markNotificationAsRead(
    req.user.id,
    req.params.id,
    { userRole: req.user.role }
  );

  res.status(200).json({
    success: true,
    data: notification,
    message: 'Notification marked as read',
  });
});

export const markAllAsRead = asyncHandler(async (req, res) => {
  const result = await notificationsService.markAllNotificationsAsRead(req.user.id, {
    userRole: req.user.role,
  });

  res.status(200).json({
    success: true,
    data: result,
    message: 'All notifications marked as read',
  });
});
