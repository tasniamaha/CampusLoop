// Structured report attributes (project.md §4.4). Public, non-sensitive fields: identifying
// details such as serial numbers or engravings belong in the private claim proof instead.

/** The colours the report form offers. Anything else is "other". */
export const LOST_FOUND_COLORS = [
  'black', 'white', 'grey', 'silver', 'gold', 'red', 'orange',
  'yellow', 'green', 'blue', 'purple', 'pink', 'brown', 'other',
] as const;
export type LostFoundColor = (typeof LOST_FOUND_COLORS)[number];

/**
 * The categories the report form offers (project.md §4.4, §7). A fixed list, not admin-managed,
 * so matching can rely on it. The database enforces the same values in CHK_lost_found_category
 * (migration 1793900000000), so changing this list also needs a new migration that replaces it.
 */
export const LOST_FOUND_CATEGORIES = [
  'electronics', 'id-cards', 'keys', 'wallets', 'bags', 'clothing', 'eyewear',
  'watches-jewellery', 'bottles-containers', 'books-stationery', 'documents', 'umbrellas', 'other',
] as const;
export type LostFoundCategory = (typeof LOST_FOUND_CATEGORIES)[number];

/**
 * A time window (itemDate to itemDateTo) spans at most this many days. The database enforces the
 * same limit in CHK_lost_found_item_window (migration 1793800000000), so changing this value also
 * needs a new migration that replaces that check.
 */
export const MAX_ITEM_WINDOW_DAYS = 30;

/**
 * Item dates may run this many days past the server's UTC date: a user in UTC+6 is already on
 * the next calendar day for six hours after UTC midnight.
 */
export const ITEM_DATE_GRACE_DAYS = 1;
