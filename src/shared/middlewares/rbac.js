import { ApiError } from '../utils/ApiError.js';

/**
 * Role-based access control middleware restricting routes to specific user roles.
 *
 * @param {...string} allowedRoles
 * @returns {import('express').RequestHandler}
 */
export function requireRole(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user?.role || !allowedRoles.includes(req.user.role)) {
      return next(new ApiError(403, 'You do not have permission to perform this action'));
    }

    return next();
  };
}

export default requireRole;
