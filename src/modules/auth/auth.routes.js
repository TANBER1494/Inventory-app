import { Router } from 'express';
import { auth } from '../../shared/middlewares/auth.js';
import { validate } from '../../shared/middlewares/validate.js';
import * as authController from './auth.controller.js';
import {
  googleLoginSchema,
  googleSignupSchema,
  logoutSchema,
  phoneLoginSchema,
  refreshSchema,
  resetPasswordSchema,
} from './auth.validation.js';

const router = Router();

router.post('/google/signup', validate(googleSignupSchema), authController.googleSignup);
router.post('/google/login', validate(googleLoginSchema), authController.googleLogin);
router.post('/login', validate(phoneLoginSchema), authController.phoneLogin);
router.post('/refresh', validate(refreshSchema), authController.refresh);
router.post('/reset-password', validate(resetPasswordSchema), authController.resetPassword);
router.post('/logout', auth, validate(logoutSchema), authController.logout);
router.get('/me', auth, authController.getMe);

export default router;
