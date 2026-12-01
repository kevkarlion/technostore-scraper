/**
 * Backfill the explicit `origin` field for every product.
 *
 * The origin used to be implicit: a product was "manual" only because it had
 * no externalId. Now `origin` is a first-class field:
 *
 *   - "supplier": the product comes from the supplier scrape (it has an externalId)
 *   - "manual":   the product was loaded by hand from the admin
 *
 * The stored value always wins: documents that already have a valid origin
 * ("manual" or "supplier") are never touched, so this script is idempotent
 * and safe to re-run.
 *
 * Usage:
 *   node scripts/backfill-product-origin.js
 *   node scripts/backfill-product-origin.js --dry-run
 */

require('dotenv/config');

const { MongoClient } = require('mongodb');

const DRY_RUN = process.argv.includes('--dry-run');
const VALID_ORIGINS = ['manual', 'supplier'];

// A document without a valid origin yet: origin missing, null or invalid.
const NO_VALID_ORIGIN = { origin: { $nin: VALID_ORIGINS } };
// A real externalId: present and not null.
const HAS_EXTERNAL_ID = { externalId: { $exists: true, $ne: null } };
// No externalId at all: null or missing.
const WITHOUT_EXTERNAL_ID = { externalId: { $in: [null] } };

const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
const DB_NAME = process.env.DB_NAME || process.env.MONGODB_DB_NAME || 'ecommerce';

if (!uri) {
  console.error('ERROR: MONGO_URI not set');
  process.exit(1);
}

async function main() {
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(DB_NAME);
  const collection = db.collection('products');

  console.log(
    `[Backfill] Product origin backfill${DRY_RUN ? ' (DRY RUN — nothing is written)' : ''}...`
  );
  console.log(`[Backfill] Database: ${DB_NAME}\n`);

  const total = await collection.countDocuments({});

  const alreadySet = await collection.countDocuments({
    origin: { $in: VALID_ORIGINS },
  });

  const pendingSupplier = await collection.countDocuments({
    ...NO_VALID_ORIGIN,
    ...HAS_EXTERNAL_ID,
  });

  const pendingManual = await collection.countDocuments({
    ...NO_VALID_ORIGIN,
    ...WITHOUT_EXTERNAL_ID,
  });

  const byOrigin = {
    supplier: await collection.countDocuments({ origin: 'supplier' }),
    manual: await collection.countDocuments({ origin: 'manual' }),
    invalid: await collection.countDocuments({ origin: { $nin: VALID_ORIGINS } }),
  };

  console.log(`[Backfill] Total products:            ${total}`);
  console.log(`[Backfill] Origin already set:        ${alreadySet}`);
  console.log(`[Backfill] Would set as "supplier":   ${pendingSupplier}`);
  console.log(`[Backfill] Would set as "manual":     ${pendingManual}`);
  console.log(`\n[Backfill] Current distribution:`);
  console.log(`[Backfill]   origin = "supplier":     ${byOrigin.supplier}`);
  console.log(`[Backfill]   origin = "manual":       ${byOrigin.manual}`);
  console.log(`[Backfill]   origin missing/invalid:  ${byOrigin.invalid}`);

  // Documents that cannot be identified as supplier products: they carry the
  // supplier tag but no externalId. Reported, never modified, never deleted.
  const untagged = await collection
    .find({ supplier: 'jotakp', ...WITHOUT_EXTERNAL_ID }, { projection: { name: 1, externalId: 1, origin: 1, status: 1, categories: 1 } })
    .toArray();

  if (untagged.length > 0) {
    console.log(`\n[Backfill] WARNING — ${untagged.length} document(s) with supplier "jotakp" and no externalId:`);
    for (const doc of untagged) {
      console.log(
        `[Backfill]   _id=${doc._id} name="${doc.name}" origin=${doc.origin ?? '(none)'} status=${doc.status ?? '(none)'}`
      );
    }
    console.log('[Backfill] These are NOT changed by this script. Review them manually.');
  }

  if (DRY_RUN) {
    console.log('\n[Backfill] DRY RUN — no changes written.\n');
    await client.close();
    return;
  }

  const supplierResult = await collection.updateMany(
    { ...NO_VALID_ORIGIN, ...HAS_EXTERNAL_ID },
    { $set: { origin: 'supplier' } },
  );

  const manualResult = await collection.updateMany(
    { ...NO_VALID_ORIGIN, ...WITHOUT_EXTERNAL_ID },
    { $set: { origin: 'manual' } },
  );

  const after = {
    supplier: await collection.countDocuments({ origin: 'supplier' }),
    manual: await collection.countDocuments({ origin: 'manual' }),
    invalid: await collection.countDocuments({ origin: { $nin: VALID_ORIGINS } }),
  };

  console.log('\n[Backfill] Done.');
  console.log(`[Backfill] Updated as "supplier": ${supplierResult.modifiedCount}`);
  console.log(`[Backfill] Updated as "manual":   ${manualResult.modifiedCount}`);
  console.log(`\n[Backfill] Distribution after:`);
  console.log(`[Backfill]   origin = "supplier":     ${after.supplier}`);
  console.log(`[Backfill]   origin = "manual":       ${after.manual}`);
  console.log(`[Backfill]   origin missing/invalid:  ${after.invalid}`);

  await client.close();
}

main().catch((e) => {
  console.error('ERROR:', e.message);
  process.exit(1);
});
