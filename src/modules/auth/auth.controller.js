import { asyncHandler } from '../../shared/utils/asyncHandler.js';
import * as authService from './auth.service.js';

export const googleSignup = asyncHandler(async (req, res) => {
  const result = await authService.signupWithGoogle(req.body, {
    userAgent: req.get('user-agent') || null,
  });
  res.status(201).json({
    success: true,
    data: result,
    message: 'Account created successfully',
  });
});

export const googleLogin = asyncHandler(async (req, res) => {
  const result = await authService.loginWithGoogle(req.body, {
    userAgent: req.get('user-agent') || null,
  });
  res.status(200).json({
    success: true,
    data: result,
    message: 'Logged in successfully',
  });
});

export const phoneLogin = asyncHandler(async (req, res) => {
  const result = await authService.loginWithPhone(req.body, {
    userAgent: req.get('user-agent') || null,
  });
  res.status(200).json({
    success: true,
    data: result,
    message: 'Logged in successfully',
  });
});

export const refresh = asyncHandler(async (req, res) => {
  const tokens = await authService.refreshTokens(req.body, {
    userAgent: req.get('user-agent') || null,
  });
  res.status(200).json({
    success: true,
    data: tokens,
    message: 'Tokens refreshed successfully',
  });
});

export const resetPassword = asyncHandler(async (req, res) => {
  const result = await authService.resetPasswordWithGoogle(req.body, {
    userAgent: req.get('user-agent') || null,
  });
  res.status(200).json({
    success: true,
    data: result,
    message: 'Password reset successfully',
  });
});

export const logout = asyncHandler(async (req, res) => {
  await authService.logout(req.user._id, {
    refreshToken: req.body?.refreshToken,
  });
  res.status(200).json({
    success: true,
    data: null,
    message: 'Logged out successfully',
  });
});

export const getMe = asyncHandler(async (req, res) => {
  const user = await authService.getMe(req.user.id);
  res.status(200).json({
    success: true,
    data: user,
    message: 'Profile fetched successfully',
  });
});
