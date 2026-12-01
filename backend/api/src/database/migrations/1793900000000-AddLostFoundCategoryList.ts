import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A fixed category list for lost-and-found reports (project.md §4.4, §7), replacing free text.
 *
 * up():
 * - legacyCategory keeps each report's original free text. The API never returns it; dropping it
 *   waits on the "Data retention" open decision.
 * - category is mapped from LOWER(TRIM(category)) by the table below. Anything else becomes
 *   'other'. The list is written out here, not imported, so this migration stays as it was run
 *   if LOST_FOUND_CATEGORIES changes later.
 * - CHK_lost_found_category keeps values outside the list out of the table.
 *
 * down() restores the original free text from legacyCategory, so it loses nothing written before
 * up(). Reports created after up() keep their list value as their category.
 */
const CATEGORY_MAP: Record<string, readonly string[]> = {
  electronics: [
    'electronics', 'electronic', 'electronic devices', 'electronic device', 'devices', 'gadgets',
    'phone', 'phones', 'mobile', 'mobile phone', 'mobile phones', 'laptop', 'laptops', 'charger',
    'chargers', 'calculator', 'calculators', 'audio', 'headphones', 'earphones', 'earbuds', 'storage',
    'usb', 'pen drive',
  ],
  'id-cards': ['id card', 'id cards', 'id', 'card', 'cards', 'student id'],
  keys: ['key', 'keys'],
  wallets: ['wallet', 'wallets', 'purse', 'purses'],
  bags: ['bag', 'bags', 'backpack', 'backpacks'],
  clothing: ['clothing', 'clothes', 'apparel', 'jacket', 'jackets'],
  eyewear: ['eyewear', 'glasses', 'spectacles', 'sunglasses'],
  'watches-jewellery': ['watch', 'watches', 'jewellery', 'jewelry'],
  'bottles-containers': ['bottle', 'bottles', 'water bottle', 'flask', 'lunch box', 'tiffin', 'container', 'containers'],
  'books-stationery': ['book', 'books', 'notebook', 'notebooks', 'stationery'],
  documents: ['document', 'documents', 'papers'],
  umbrellas: ['umbrella', 'umbrellas'],
};

const CATEGORIES = [...Object.keys(CATEGORY_MAP), 'other'];
const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;

export class AddLostFoundCategoryList1793900000000 implements MigrationInterface {
  name = 'AddLostFoundCategoryList1793900000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE `lost_found_reports` ADD COLUMN `legacyCategory` varchar(80) NULL');
    await q.query('UPDATE `lost_found_reports` SET `legacyCategory` = `category`');

    const cases = Object.entries(CATEGORY_MAP)
      .map(([value, raws]) => `WHEN LOWER(TRIM(\`category\`)) IN (${raws.map(quote).join(', ')}) THEN ${quote(value)}`)
      .join('\n          ');
    await q.query(`
      UPDATE \`lost_found_reports\`
      SET \`category\` = CASE
          ${cases}
          ELSE 'other'
        END
    `);

    await q.query(`
      ALTER TABLE \`lost_found_reports\`
        MODIFY \`category\` varchar(30) NOT NULL,
        ADD CONSTRAINT \`CHK_lost_found_category\` CHECK (\`category\` IN (${CATEGORIES.map(quote).join(', ')}))
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE \`lost_found_reports\`
        DROP CHECK \`CHK_lost_found_category\`,
        MODIFY \`category\` varchar(80) NOT NULL
    `);
    await q.query('UPDATE `lost_found_reports` SET `category` = `legacyCategory` WHERE `legacyCategory` IS NOT NULL');
    await q.query('ALTER TABLE `lost_found_reports` DROP COLUMN `legacyCategory`');
  }
}
