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
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { connectDB, disconnectDB } from '../config/db.js';
import { PRODUCT_UNITS, normalizeBarcodes } from '../shared/utils/product.js';
import { getNextCatalogVersion } from '../modules/catalog/catalog.service.js';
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

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
  const inputPath = process.argv[2]
    ? path.resolve(process.argv[2])
    : DEFAULT_DATA_PATH;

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

  let inserted = 0;
  let skipped = 0;

  try {
    for (const entry of validated) {
      // 5a. Skip if any of the entry's barcodes already exist in MasterProduct
      if (entry.barcodes.length > 0) {
        const existingByBarcode = await MasterProduct.findOne({
          barcodes: { $in: entry.barcodes },
        })
          .select('_id name')
          .lean();

        if (existingByBarcode) {
          console.log(
            `  ⊘ Skipped "${entry.name}" — barcode already exists on "${existingByBarcode.name}"`
          );
          skipped++;
          continue;
        }
      } else {
        // 5b. For loose products (barcodes: []), skip if same name already exists
        const existingByName = await MasterProduct.findOne({
          name: entry.name,
          'barcodes.0': { $exists: false },
        })
          .select('_id')
          .lean();

        if (existingByName) {
          console.log(`  ⊘ Skipped "${entry.name}" — loose product with same name already exists`);
          skipped++;
          continue;
        }
      }

      // 6. Insert with the next catalogVersion
      const catalogVersion = await getNextCatalogVersion();
      const product = new MasterProduct({
        name: entry.name,
        category: entry.category,
        unit: entry.unit,
        barcodes: entry.barcodes,
        catalogVersion,
      });

      await product.save();
      console.log(`  ✓ Inserted "${entry.name}" (v${catalogVersion})`);
      inserted++;
    }

    console.log(
      `\n[Seed] Done. Inserted: ${inserted}, Skipped: ${skipped}, Total in file: ${validated.length}`
    );
  } finally {
    await disconnectDB();
    console.log('[Seed] MongoDB disconnected.');
  }
}

main().catch((err) => {
  console.error('[Seed] Unexpected error:', err);
  process.exit(1);
});
