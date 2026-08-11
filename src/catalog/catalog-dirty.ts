// Redis SET of businessIds whose inventory changed and needs pushing to their
// Meta catalog. InventoryService adds to it on every product write; the
// CatalogSchedulerService drains it every few seconds → near-real-time push
// (Meta has no push-back webhook, so OUR platform owns the push). Pure constant
// (no imports) so InventoryService can use it without a module dependency on the
// catalog module.
export const CATALOG_DIRTY_SET_KEY = 'catalog:dirty:businesses';
