#!/usr/bin/env node

/**
 * Seed Master Catalog from a JSON file into the MasterProduct collection.
 *
 * Usage:
 *   npm run seed                                   # uses data/master-catalog.sample.json
 *   node src/scripts/seedMasterCatalog.js path.json # uses a custom file
 *
 * Idempotent: skips products whose barcodes already exist in MasterProduct,
 * and skips loose products (barcodes: []) whose name already exists.
 * Allocates catalogVersion numbers in a single atomic batch without N+1 queries.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { connectDB, disconnectDB } from '../config/db.js';
import { PRODUCT_UNITS, normalizeBarcodes } from '../shared/utils/product.js';
import { reserveCatalogVersions } from '../modules/catalog/catalog.service.js';
import { MasterProduct } from '../modules/catalog/masterProduct.model.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

const DEFAULT_DATA_PATH = path.join(PROJECT_ROOT, 'data', 'master-catalog.sample.json');

// ── Zod schema for each catalog entry ──────────────────────────────────────

const catalogEntrySchema = z.object({
  name: z.string().trim().min(1, 'Product name is required'),
  category: z.string().trim().min(1, 'Category cannot be empty').default('عام'),
  unit: z.enum(PRODUCT_UNITS).default('قطعة'),
  barcodes: z
    .array(z.string().trim().min(1, 'Barcode cannot be empty'))
    .default([])
    .transform((items) => normalizeBarcodes(items)),
});

/**
 * Inserts non-conflicting validated catalog entries in bulk, reserving a single
 * atomic block of catalogVersion numbers to avoid N+1 database queries.
 *
 * @param {Array<{ name: string, category: string, unit: string, barcodes: string[] }>} validated
 * @returns {Promise<{ inserted: number, skipped: number }>}
 */
export async function seedValidatedEntries(validated) {
  const allBarcodes = [];
  const looseNames = new Set();

  for (const entry of validated) {
    if (entry.barcodes.length > 0) {
      allBarcodes.push(...entry.barcodes);
    } else {
      looseNames.add(entry.name);
    }
  }

  const orConditions = [];
  if (allBarcodes.length > 0) {
    orConditions.push({ barcodes: { $in: allBarcodes } });
  }
  if (looseNames.size > 0) {
    orConditions.push({
      'barcodes.0': { $exists: false },
      name: { $in: Array.from(looseNames) },
    });
  }

  const existingProducts =
    orConditions.length > 0
      ? await MasterProduct.find({ $or: orConditions }).select('name barcodes').lean()
      : [];

  const existingBarcodeToName = new Map();
  const existingLooseNames = new Set();

  for (const existing of existingProducts) {
    const barcodes = existing.barcodes || [];
    if (barcodes.length > 0) {
      for (const barcode of barcodes) {
        existingBarcodeToName.set(barcode, existing.name);
      }
    } else {
      existingLooseNames.add(existing.name);
    }
  }

  const toInsert = [];
  let skipped = 0;

  for (const entry of validated) {
    if (entry.barcodes.length > 0) {
      const conflictingBarcode = entry.barcodes.find((bc) => existingBarcodeToName.has(bc));
      if (conflictingBarcode) {
        console.log(
          `  ⊘ Skipped "${entry.name}" — barcode already exists on "${existingBarcodeToName.get(conflictingBarcode)}"`
        );
        skipped += 1;
        continue;
      }
    } else if (existingLooseNames.has(entry.name)) {
      console.log(`  ⊘ Skipped "${entry.name}" — loose product with same name already exists`);
      skipped += 1;
      continue;
    } else {
      existingLooseNames.add(entry.name);
    }

    toInsert.push(entry);
  }

  if (toInsert.length === 0) {
    return { inserted: 0, skipped };
  }

  const { startVersion } = await reserveCatalogVersions(toInsert.length);
  const docs = toInsert.map((entry, idx) => ({
    name: entry.name,
    category: entry.category,
    unit: entry.unit,
    barcodes: entry.barcodes,
    catalogVersion: startVersion + idx,
    isActive: true,
  }));

  await MasterProduct.insertMany(docs, { ordered: false });

  for (const doc of docs) {
    console.log(`  ✓ Inserted "${doc.name}" (v${doc.catalogVersion})`);
  }

  return { inserted: docs.length, skipped };
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
  const inputPath = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_DATA_PATH;

  console.log(`[Seed] Reading catalog from: ${inputPath}`);

  // 1. Read & parse JSON
  let rawData;
  try {
    const fileContent = await readFile(inputPath, 'utf-8');
    rawData = JSON.parse(fileContent);
  } catch (err) {
    console.error(`[Seed] Failed to read or parse ${inputPath}: ${err.message}`);
    process.exit(1);
  }

  if (!Array.isArray(rawData) || rawData.length === 0) {
    console.error('[Seed] JSON file must contain a non-empty array of products.');
    process.exit(1);
  }

  // 2. Validate every entry with Zod
  const validated = [];
  const validationErrors = [];

  for (let i = 0; i < rawData.length; i++) {
    const result = catalogEntrySchema.safeParse(rawData[i]);
    if (!result.success) {
      const issues = result.error.issues
        .map((issue) => `  - ${issue.path.join('.') || 'root'}: ${issue.message}`)
        .join('\n');
      validationErrors.push(`[${i}] "${rawData[i]?.name || '?'}":\n${issues}`);
    } else {
      validated.push(result.data);
    }
  }

  if (validationErrors.length > 0) {
    console.error(`[Seed] Validation errors in ${validationErrors.length} entries:\n`);
    for (const msg of validationErrors) {
      console.error(msg);
    }
    process.exit(1);
  }

  // 3. Check for duplicate barcodes within the input file itself
  const seenBarcodes = new Map();
  for (let i = 0; i < validated.length; i++) {
    for (const barcode of validated[i].barcodes) {
      if (seenBarcodes.has(barcode)) {
        console.error(
          `[Seed] Duplicate barcode "${barcode}" found in input at index ${i} ` +
            `(already at index ${seenBarcodes.get(barcode)}). ` +
            `Fix the JSON file and retry.`
        );
        process.exit(1);
      }
      seenBarcodes.set(barcode, i);
    }
  }

  console.log(`[Seed] Validated ${validated.length} entries. Connecting to MongoDB...`);

  // 4. Connect to MongoDB
  await connectDB();

  try {
    const { inserted, skipped } = await seedValidatedEntries(validated);

    console.log(
      `\n[Seed] Done. Inserted: ${inserted}, Skipped: ${skipped}, Total in file: ${validated.length}`
    );
  } finally {
    await disconnectDB();
    console.log('[Seed] MongoDB disconnected.');
  }
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  main().catch((err) => {
    console.error('[Seed] Unexpected error:', err);
    process.exit(1);
  });
}
