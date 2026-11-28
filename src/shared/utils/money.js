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

  // Use the shortest round-trip decimal string (e.g. 1.005 -> "1.005"), expanding exponents.
  const trimmed = typeof amount === 'string' ? amount.trim() : null;
  const decimalString =
    trimmed !== null && /^\d*\.?\d*$/.test(trimmed)
      ? trimmed
      : toPlainDecimalString(numericAmount);

  const match = /^[+]?(\d*)(?:\.(\d*))?$/.exec(decimalString);
  if (!match || (match[1] === '' && !match[2])) {
    throw new ApiError(400, 'Amount must be a valid non-negative number');
  }

  const intPart = match[1] || '0';
  const fraction = (match[2] || '').padEnd(3, '0');
  let piasters = BigInt(intPart + fraction.slice(0, 2));
  if (fraction[2] >= '5') {
    piasters += 1n; // round half-up on the 3rd fractional digit
  }

  if (piasters > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ApiError(400, 'Converted piaster amount exceeds safe integer limits');
  }

  return Number(piasters);
}

/**
 * Renders a finite non-negative number as a plain decimal string without exponent notation.
 *
 * @param {number} value
 * @returns {string}
 */
function toPlainDecimalString(value) {
  const str = String(Object.is(value, -0) ? 0 : value);
  if (!/e/i.test(str)) {
    return str;
  }
  return value.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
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
