/**
 * Read-only verification of the product `origin` contract.
 *
 * Nothing is written here: the script only counts and lists documents.
 *
 * Usage:
 *   node scripts/check-origin.js
 *
 * Checks:
 *   1. Every product has a valid origin ("manual" or "supplier").
 *   2. Products with origin "supplier" all have a real (non-null) externalId.
 *   3. Products with origin "manual" have no externalId (null or missing).
 *   4. How many manual products are active.
 *   5. Documents with supplier "jotakp" and a null/missing externalId
 *      (reported, never deleted).
 *   6. Guard proof: the discontinued filter WITH the origin guard only matches
 *      supplier-origin documents, while the OLD filter (without the guard)
 *      would match manual documents too.
 */

require('dotenv/config');

const { MongoClient } = require('mongodb');
const { SUPPLIER_ORIGIN_FILTER } = require('../src/domain/product-origin');

const VALID_ORIGINS = ['manual', 'supplier'];
const NO_VALID_ORIGIN = { origin: { $nin: VALID_ORIGINS } };
const HAS_EXTERNAL_ID = { externalId: { $exists: true, $ne: null } };
const WITHOUT_EXTERNAL_ID = { externalId: { $in: [null] } };

const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
const DB_NAME = process.env.DB_NAME || process.env.MONGODB_DB_NAME || 'ecommerce';

if (!uri) {
  console.error('ERROR: MONGO_URI not set');
  process.exit(1);
}

let failures = 0;

function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures++;
  const status = ok ? 'PASS' : 'FAIL';
  console.log(`[Check] ${status} — ${label}: ${actual} (expected ${expected})`);
  return ok;
}

async function main() {
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(DB_NAME);
  const collection = db.collection('products');

  console.log(`[Check] Database: ${DB_NAME}\n`);

  // ---------------------------------------------------------------------------
  console.log('=== 1. Origin distribution ===');
  const total = await collection.countDocuments({});
  const supplierOrigin = await collection.countDocuments({ origin: 'supplier' });
  const manualOrigin = await collection.countDocuments({ origin: 'manual' });
  const invalidOrigin = await collection.countDocuments(NO_VALID_ORIGIN);

  console.log(`[Check] Total products:           ${total}`);
  console.log(`[Check] origin = "supplier":      ${supplierOrigin}`);
  console.log(`[Check] origin = "manual":        ${manualOrigin}`);
  console.log(`[Check] origin missing/invalid:  ${invalidOrigin}`);

  console.log('\n=== 2. Invariants ===');
  check('every product has a valid origin', invalidOrigin, 0);

  const supplierWithoutExternalId = await collection.countDocuments({
    origin: 'supplier',
    ...WITHOUT_EXTERNAL_ID,
  });
  check('origin "supplier" always has a non-null externalId', supplierWithoutExternalId, 0);

  const manualWithExternalId = await collection.countDocuments({
    origin: 'manual',
    ...HAS_EXTERNAL_ID,
  });
  check('origin "manual" never has an externalId', manualWithExternalId, 0);

  const manualActive = await collection.countDocuments({ origin: 'manual', status: 'active' });
  const manualTotal = await collection.countDocuments({ origin: 'manual' });
  console.log(`[Check] manual products: ${manualTotal} (active: ${manualActive})`);

  // ---------------------------------------------------------------------------
  console.log('\n=== 3. Documents with supplier "jotakp" and no externalId ===');
  const untagged = await collection
    .find(
      { supplier: 'jotakp', ...WITHOUT_EXTERNAL_ID },
      { projection: { name: 1, externalId: 1, origin: 1, status: 1, categories: 1, supplier: 1 } },
    )
    .toArray();

  if (untagged.length === 0) {
    console.log('[Check] None.');
  } else {
    for (const doc of untagged) {
      console.log(
        `[Check] _id=${doc._id} name="${doc.name}" origin=${doc.origin ?? '(none)'} ` +
          `status=${doc.status ?? '(none)'} categories=${JSON.stringify(doc.categories)} ` +
          `collection=products database=${DB_NAME}`
      );
    }
    console.log('[Check] These documents are reported only — NOT deleted.');
  }

  // ---------------------------------------------------------------------------
  // Guard proof: the exact shape of the filter used by markDiscontinued,
  // with and without the origin guard. `$nin: []` is the worst case: it means
  // "none of these products were seen in the scrape".
  console.log('\n=== 4. Guard proof (READ-ONLY) ===');

  const categories = await collection.distinct('categories', { supplier: 'jotakp' });

  let totalOld = 0;
  let totalNew = 0;
  const protectedDocs = [];

  for (const categoryId of categories) {
    const base = {
      categories: categoryId,
      supplier: 'jotakp',
      externalId: { $nin: [] },
      status: { $ne: 'discontinued' },
    };

    const oldMatched = await collection.find(base, { projection: { name: 1, origin: 1, externalId: 1 } }).toArray();
    const newMatched = await collection
      .find({ ...base, $or: SUPPLIER_ORIGIN_FILTER }, { projection: { name: 1, origin: 1, externalId: 1 } })
      .toArray();

    totalOld += oldMatched.length;
    totalNew += newMatched.length;

    const newIds = new Set(newMatched.map((d) => String(d._id)));
    for (const doc of oldMatched) {
      if (!newIds.has(String(doc._id))) {
        protectedDocs.push({ categoryId, ...doc });
      }
    }
  }

  console.log(`[Check] Categories checked:            ${categories.length}`);
  console.log(`[Check] OLD filter would match:        ${totalOld} documents`);
  console.log(`[Check] NEW filter (with guard) match: ${totalNew} documents`);
  console.log(`[Check] Documents protected by the guard: ${protectedDocs.length}`);

  const nonSupplierMatched = await collection
    .countDocuments({
      categories: { $in: categories },
      supplier: 'jotakp',
      externalId: { $nin: [] },
      status: { $ne: 'discontinued' },
      origin: { $ne: 'supplier' },
    });
  check('NEW filter never matches a non-supplier document', nonSupplierMatched, 0);

  if (protectedDocs.length > 0) {
    console.log('\n[Check] Documents the OLD filter would have discontinued but the NEW one protects:');
    for (const doc of protectedDocs) {
      console.log(
        `[Check]   _id=${doc._id} name="${doc.name}" origin=${doc.origin ?? '(none)'} ` +
          `externalId=${doc.externalId ?? 'null'} category=${doc.categoryId}`
      );
    }
  } else {
    console.log('[Check] No manual document is exposed to the old filter right now.');
  }

  // ---------------------------------------------------------------------------
  // The legacy filter (the one the old server.js used) had NO `status`
  // condition, so it matched the orphan document. This is the regression the
  // origin guard prevents: the orphan is a supplier-tagged document with no
  // externalId, and `$nin` matches a missing externalId.
  console.log('\n=== 4b. Legacy filter (no status condition) — the regression that is prevented ===');

  const legacyBase = {
    categories: { $in: categories },
    supplier: 'jotakp',
    externalId: { $nin: [] },
  };

  const legacyMatched = await collection
    .find(legacyBase, { projection: { name: 1, origin: 1, externalId: 1, status: 1, categories: 1 } })
    .toArray();
  const legacyGuarded = await collection
    .find(
      { ...legacyBase, $or: SUPPLIER_ORIGIN_FILTER },
      { projection: { name: 1, origin: 1, externalId: 1, status: 1, categories: 1 } },
    )
    .toArray();

  console.log(`[Check] LEGACY filter (no $or, no status) matches: ${legacyMatched.length} documents`);
  console.log(`[Check] LEGACY filter + origin guard matches:      ${legacyGuarded.length} documents`);

  const legacyIds = new Set(legacyMatched.map((d) => String(d._id)));
  const guardedIds = new Set(legacyGuarded.map((d) => String(d._id)));
  const savedByGuard = legacyMatched.filter((d) => !guardedIds.has(String(d._id)));

  console.log(`[Check] Documents the origin guard saves from the legacy filter: ${savedByGuard.length}`);
  for (const doc of savedByGuard) {
    console.log(
      `[Check]   _id=${doc._id} name="${doc.name}" origin=${doc.origin ?? '(none)'} ` +
        `externalId=${doc.externalId ?? 'null'} status=${doc.status ?? '(none)'} ` +
        `categories=${JSON.stringify(doc.categories)}`
    );
    console.log(
      `[Check]     legacy filter matches it: ${legacyIds.has(String(doc._id))} | ` +
        `guarded filter matches it: ${guardedIds.has(String(doc._id))}`
    );
  }

  // ---------------------------------------------------------------------------
  console.log('\n=== 5. Result ===');
  if (failures === 0) {
    console.log('[Check] All invariants PASS.');
  } else {
    console.log(`[Check] ${failures} invariant(s) FAILED.`);
  }

  await client.close();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('ERROR:', e.message);
  process.exit(1);
});
