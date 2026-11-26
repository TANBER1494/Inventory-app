import { ApiError } from './ApiError.js';

/**
 * Converts an EGP monetary amount to integer piasters.
 * Rejects non-numeric, NaN, non-finite, negative, and unsafe-integer outputs.
 *
 * @param {number | string} amount - Amount in Egyptian Pounds (EGP).
 * @returns {number} Non-negative integer piasters.
 */
export function egpToPiasters(amount) {
  if (typeof amount === 'string') {
    if (amount.trim() === '') {
      throw new ApiError(400, 'Amount must be a valid non-negative number');
    }
  } else if (typeof amount !== 'number') {
    throw new ApiError(400, 'Amount must be a valid non-negative number');
  }

  const numericAmount = Number(amount);

  if (!Number.isFinite(numericAmount) || numericAmount < 0) {
    throw new ApiError(400, 'Amount must be a finite non-negative number');
  }

  const piasters = Math.round(numericAmount * 100);

  if (!Number.isSafeInteger(piasters)) {
    throw new ApiError(400, 'Converted piaster amount exceeds safe integer limits');
  }

  // Normalize -0 (from inputs like -0 or "-0") to 0.
  return piasters === 0 ? 0 : piasters;
}

/**
 * Converts an integer piaster amount to an EGP number rounded to 2 decimal places.
 * Enforces strict integer safety and rejects negative or non-integer inputs.
 *
 * @param {number} piasters - Non-negative integer piasters.
 * @returns {number} Amount in EGP with up to 2 decimal places.
 */
export function piastersToEgp(piasters) {
  if (typeof piasters !== 'number' || !Number.isSafeInteger(piasters) || piasters < 0) {
    throw new ApiError(400, 'Piasters must be a non-negative safe integer');
  }

  return Number((piasters / 100).toFixed(2));
}

export default {
  egpToPiasters,
  piastersToEgp,
};
