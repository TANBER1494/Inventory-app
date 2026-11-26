import { asyncHandler } from '../../shared/utils/asyncHandler.js';
import * as sessionsService from './sessions.service.js';

export const finalizeSession = asyncHandler(async (req, res) => {
  const { session, created } = await sessionsService.finalizeSession(req.user.id, req.body);

  res.status(created ? 201 : 200).json({
    success: true,
    data: session,
    message: created
      ? 'Inventory session finalized successfully'
      : 'Inventory session already finalized',
  });
});

export const listSessions = asyncHandler(async (req, res) => {
  const result = await sessionsService.listSessions(req.user.id, req.query);

  res.status(200).json({
    success: true,
    data: result,
    message: 'Inventory sessions fetched successfully',
  });
});

export const getSessionById = asyncHandler(async (req, res) => {
  const session = await sessionsService.getSessionById(req.user.id, req.params.id);

  res.status(200).json({
    success: true,
    data: session,
    message: 'Inventory session fetched successfully',
  });
});
