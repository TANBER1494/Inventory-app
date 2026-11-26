export const PRODUCT_UNITS = Object.freeze(['قطعة', 'كيلو', 'علبة', 'كرتونة', 'لتر']);

/**
 * Normalizes a barcode list by trimming each entry, removing empty strings,
 * and deduplicating while preserving insertion order.
 *
 * @param {unknown} barcodes
 * @returns {string[]}
 */
export function normalizeBarcodes(barcodes) {
  if (!Array.isArray(barcodes)) {
    return [];
  }

  const cleaned = barcodes
    .map((barcode) => (typeof barcode === 'string' ? barcode.trim() : String(barcode ?? '').trim()))
    .filter(Boolean);

  return [...new Set(cleaned)];
}

/**
 * Escapes special regular expression characters for safe substring search.
 *
 * @param {string} value
 * @returns {string}
 */
export function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
