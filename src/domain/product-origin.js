"use strict";
/**
 * Product origin rules — shared by every write path of the scraper.
 *
 * Mirrors the canonical implementation in the TechnoStore app
 * (app/src/domain/product-origin.ts). The app persists an explicit `origin`
 * on every product:
 *
 *   - "supplier": the product came from the supplier scrape (it has an externalId)
 *   - "manual":   the product was loaded by hand from the admin
 *
 * The origin used to be implicit (a product was "manual" only because it had
 * no externalId). That was fragile: the scraper's discontinued filter used
 * `$nin`, which also matches documents whose externalId is null or missing,
 * so a manually created product could be discontinued automatically.
 *
 * This module holds the rule ONCE so the scraper and the app agree on it.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.MANUAL_ORIGIN_FILTER = exports.SUPPLIER_ORIGIN_FILTER = void 0;
exports.resolveOrigin = resolveOrigin;
/**
 * MongoDB condition that matches documents FROM THE SUPPLIER.
 *
 * The second branch covers documents written before the backfill (no
 * `origin`): it only counts a real externalId, never null nor missing.
 *
 * NOTE: do NOT use `{ externalId: { $ne: null } }` here — `$ne` also matches
 * documents where the field is MISSING, which would let manual products back
 * into the update. `$exists: true` + `$ne: null` is required.
 */
exports.SUPPLIER_ORIGIN_FILTER = [
    { origin: "supplier" },
    { origin: { $exists: false }, externalId: { $exists: true, $ne: null } },
];
/**
 * MongoDB condition that matches documents LOADED BY HAND.
 *
 * The second branch covers documents written before the backfill: no `origin`
 * and with externalId absent or null.
 */
exports.MANUAL_ORIGIN_FILTER = [
    { origin: "manual" },
    { origin: { $exists: false }, externalId: { $in: [null] } },
];
/**
 * Resolves the origin of a document.
 *
 * The stored `origin` wins. For documents written before the backfill it is
 * derived from the externalId: with externalId it came from the supplier,
 * without externalId it was loaded by hand.
 */
function resolveOrigin(doc) {
    if (doc.origin === "manual" || doc.origin === "supplier") {
        return doc.origin;
    }
    return doc.externalId ? "supplier" : "manual";
}
