// Loads demo tenants, staff, catalogs and ~30 days of trading history.
//   npm run seed            -> seeds if the demo tenants are not there yet
//   npm run seed -- --reset -> wipes ALL data first, then seeds
// Every value here is fictional demo data.
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminPool, withAdmin, closePools } from './db.js';
import { migrate } from './migrate.js';
import { provisionTenant } from './provision.js';
import { encryptSecret } from './mfa.js';
import { computeMetrics } from './metrics.js';
import { postDay } from './accounting.js';
import { runBackups } from './regions.js';
import { computeBasket, settlePayments, rewardBase, maxRedeemablePoints, pointsEarned } from '../public/shared/calc.js';

export const DEMO_PASSWORD = 'password123';
const DAYS = 30;

// Deterministic PRNG so every seed produces the same history.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TENANTS = [
  {
    slug: 'kofis-corner', business_name: "Kofi's Corner Bookshop", business_type: 'retail', currency: 'GHS', timezone: 'Africa/Accra',
    address: '14 Oxford Street, Osu, Accra', phone: '+233 20 000 0001', tax_name: 'VAT', tax_rate: 15, tax_inclusive: false,
    plan_code: 'starter', subscription_status: 'trialing', trial_days_left: 6, created_days_ago: 38,
    owner: { name: 'Kofi Mensah', email: 'kofi@kofis-corner.test', pin: '1111' },
    staff: [
      { name: 'Abena Owusu', email: 'abena@kofis-corner.test', role: 'manager', pin: '2222' },
      { name: 'Yaw Boateng', email: 'yaw@kofis-corner.test', role: 'cashier', pin: '3333' },
      { name: 'Efua Asante', email: 'efua@books-and-tax.test', role: 'accountant' },
    ],
    stores: [{ name: 'Osu', registers: ['Till 1', 'Till 2'] }],
    salesPerDay: [25, 45],
    // A bookshop in Osu: Ghanaian literature, children's books, exam
    // preparation and reference books, plus stationery and school supplies.
    // Books are VAT-exempt in Ghana; stationery carries VAT. Prices in pesewas.
    categories: ['Ghanaian literature', "Children's books", 'Exam prep', 'Reference', 'Stationery', 'School supplies'],
    extraTaxes: [{ name: 'Exempt (books)', rate: 0 }],
    // Listed from best to slowest seller (the demo sales follow this order).
    products: [
      ['Stationery', 'Exercise Book, 40 leaves', 'ST-EXB-40', 500, 300],
      ['Stationery', 'Ballpoint Pen, blue', 'ST-PEN-BLU', 300, 150],
      ['Stationery', 'Exercise Book, 80 leaves', 'ST-EXB-80', 900, 550],
      ['Exam prep', "Approacher's BECE Past Questions: Mathematics", 'EX-APPR-MATH', 4500, 3000, null, 'zero'],
      ['Exam prep', "Approacher's BECE Past Questions: English Language", 'EX-APPR-ENG', 4500, 3000, null, 'zero'],
      ['Stationery', 'HB Pencils, pack of 12', 'ST-PNCL-12', 2400, 1500],
      ['School supplies', 'Eraser and Sharpener Set', 'SC-ERASE-SHRP', 600, 320],
      ['School supplies', '30 cm Ruler', 'SC-RULER-30', 500, 250],
      ['Exam prep', 'Aki-Ola Core Mathematics for SHS', 'EX-AKIOLA-MATH', 9000, 6300, null, 'zero'],
      ['Stationery', 'Counter Book', 'ST-CNTR', null, null, [['2 quire', 1800, 1100], ['3 quire', 2500, 1550], ['4 quire', 3200, 2000]]],
      ['Exam prep', 'WASSCE Past Questions: English Language', 'EX-WASSCE-ENG', 5000, 3300, null, 'zero'],
      ['Exam prep', 'Aki-Ola Integrated Science for SHS', 'EX-AKIOLA-SCI', 8500, 5900, null, 'zero'],
      ["Children's books", "Sosu's Call (Meshack Asare)", 'BK-ASARE-SOSU', 4500, 2900, null, 'zero'],
      ['School supplies', 'Crayons, 12 colours', 'SC-CRAYON-12', 1500, 900],
      ['Stationery', 'A4 Printing Paper, ream of 500', 'ST-A4-REAM', 8500, 6600],
      ['School supplies', 'Mathematical Set (geometry set)', 'SC-MATHSET', 4500, 2900],
      ['Stationery', 'Brown Envelopes A4, pack of 10', 'ST-ENV-A4', 1500, 900],
      ["Children's books", 'Ananse Stories for Children', 'BK-KIDS-ANAN', 3500, 2200, null, 'zero'],
      ['Stationery', 'Permanent Marker, black', 'ST-MARK-BLK', 800, 450],
      ['Stationery', 'Sticky Notes, 3 x 3 in', 'ST-STICKY', 1200, 700],
      ["Children's books", 'My First Twi Words (picture book)', 'BK-KIDS-TWI', 3000, 1900, null, 'zero'],
      ['Ghanaian literature', 'The Dilemma of a Ghost (Ama Ata Aidoo)', 'BK-AIDOO-DILM', 6000, 3900, null, 'zero'],
      ['Ghanaian literature', 'The Marriage of Anansewa (Efua Sutherland)', 'BK-SUTH-ANAN', 6000, 3900, null, 'zero'],
      ['Ghanaian literature', 'Anowa (Ama Ata Aidoo)', 'BK-AIDOO-ANOW', 6500, 4200, null, 'zero'],
      ['Stationery', 'Box File', 'ST-BOXFILE', 2500, 1600],
      ["Children's books", "Kwajo and the Brassman's Secret (Meshack Asare)", 'BK-ASARE-KWAJ', 5000, 3200, null, 'zero'],
      ['Reference', 'Twi-English / English-Twi Dictionary', 'RF-TWI-DICT', 8000, 5200, null, 'zero'],
      ['Reference', 'Holy Bible (King James Version)', 'RF-BIBLE-KJV', 12000, 8200, null, 'zero'],
      ['Ghanaian literature', 'The Beautyful Ones Are Not Yet Born (Ayi Kwei Armah)', 'BK-ARMAH-BEAU', 12000, 8000, null, 'zero'],
      ['Ghanaian literature', 'Changes: A Love Story (Ama Ata Aidoo)', 'BK-AIDOO-CHNG', 9500, 6300, null, 'zero'],
      ['Ghanaian literature', 'The Girl Who Can and Other Stories (Ama Ata Aidoo)', 'BK-AIDOO-GIRL', 5500, 3600, null, 'zero'],
      ['Reference', 'Atlas for Ghana Schools', 'RF-ATLAS-GH', 7500, 5000, null, 'zero'],
      ['Ghanaian literature', 'Faceless (Amma Darko)', 'BK-DARKO-FACE', 8500, 5600, null, 'zero'],
      ['Ghanaian literature', 'Ghana: The Autobiography of Kwame Nkrumah', 'BK-NKRU-AUTO', 15000, 10200, null, 'zero'],
      ['Ghanaian literature', 'Fragments (Ayi Kwei Armah)', 'BK-ARMAH-FRAG', 11000, 7300, null, 'zero'],
      ['School supplies', 'Scientific Calculator (Casio fx-82)', 'SC-CALC-FX82', 22000, 16500],
      ['Ghanaian literature', 'Homegoing (Yaa Gyasi)', 'BK-GYASI-HOME', 18500, 13000, null, 'zero'],
      ['Ghanaian literature', 'The Hundred Wells of Salaga (Ayesha Harruna Attah)', 'BK-ATTAH-SALG', 15000, 10500, null, 'zero'],
      ['Reference', "Oxford Advanced Learner's Dictionary", 'RF-OXF-OALD', 35000, 26000, null, 'zero'],
      ['School supplies', 'School Bag', 'SC-BAG', 15000, 10000],
    ],
  },
  {
    slug: 'ama-cafe', business_name: "Ama's Café", business_type: 'cafe', currency: 'GHS', timezone: 'Africa/Accra',
    address: '7 Ring Road, East Legon, Accra', phone: '+233 20 000 0002', tax_name: 'VAT (incl.)', tax_rate: 15, tax_inclusive: true,
    plan_code: 'growth', subscription_status: 'active', created_days_ago: 120,
    owner: { name: 'Ama Darko', email: 'ama@ama-cafe.test', pin: '1111' },
    staff: [
      { name: 'Kwame Adjei', email: 'kwame@ama-cafe.test', role: 'manager', pin: '2222' },
      { name: 'Esi Quaye', email: 'esi@ama-cafe.test', role: 'cashier', pin: '3333' },
      { name: 'Nana Ofori', email: 'nana@ama-cafe.test', role: 'cashier', pin: '4444' },
      { name: 'Efua Asante', email: 'efua@books-and-tax.test', role: 'accountant' },
    ],
    stores: [{ name: 'East Legon', registers: ['Counter', 'Patio'] }, { name: 'Airport City', registers: ['Counter'] }],
    salesPerDay: [40, 70],
    categories: ['Coffee', 'Tea', 'Pastries', 'Cold drinks', 'Breakfast'],
    products: [
      ['Coffee', 'Latte', 'LAT', null, null, [['Small', 2800, 900], ['Medium', 3400, 1100], ['Large', 3900, 1300]]],
      ['Coffee', 'Cappuccino', 'CAP', null, null, [['Small', 2800, 900], ['Medium', 3400, 1100], ['Large', 3900, 1300]]],
      ['Coffee', 'Americano', 'AME', null, null, [['Small', 2200, 600], ['Large', 2900, 800]]],
      ['Coffee', 'Espresso', 'ESP', 1800, 500],
      ['Coffee', 'Mocha', 'MOC', 4200, 1500],
      ['Tea', 'Lemongrass Tea', 'TEA-LEM', 1800, 400],
      ['Tea', 'Hibiscus (Sobolo)', 'SOB', 2000, 500],
      ['Tea', 'Chai Latte', 'CHAI', 3200, 1000],
      ['Pastries', 'Croissant', 'CRO', 2200, 900],
      ['Pastries', 'Chocolate Muffin', 'MUF-CHO', 2000, 800],
      ['Pastries', 'Banana Bread Slice', 'BAN-BR', 1800, 600],
      ['Pastries', 'Meat Pie', 'MPIE', 2500, 1100],
      ['Cold drinks', 'Iced Latte', 'ICE-LAT', 3800, 1200],
      ['Cold drinks', 'Fresh Pineapple Juice', 'JUI-PIN', 2600, 900],
      ['Cold drinks', 'Mango Smoothie', 'SMO-MAN', 3500, 1300],
      ['Cold drinks', 'Sparkling Water', 'SPK-WAT', 1500, 600],
      ['Breakfast', 'Egg & Avocado Toast', 'BRK-AVO', 5500, 2200],
      ['Breakfast', 'Waakye Bowl', 'BRK-WAA', 4800, 1900],
      ['Breakfast', 'Pancake Stack', 'BRK-PAN', 4500, 1600],
    ],
  },
  {
    slug: 'healthplus', business_name: 'HealthPlus Pharmacy', business_type: 'pharmacy', currency: 'NGN', timezone: 'Africa/Lagos',
    address: '22 Admiralty Way, Lekki, Lagos', phone: '+234 800 000 0003', tax_name: 'VAT', tax_rate: 7.5, tax_inclusive: false,
    plan_code: 'growth', subscription_status: 'active', created_days_ago: 75,
    extraTaxes: [{ name: 'Zero-rated (medicines)', rate: 0 }],
    owner: { name: 'Chidi Okafor', email: 'chidi@healthplus.test', pin: '1111' },
    staff: [
      { name: 'Ngozi Eze', email: 'ngozi@healthplus.test', role: 'manager', pin: '2222' },
      { name: 'Tunde Bello', email: 'tunde@healthplus.test', role: 'cashier', pin: '3333' },
      { name: 'Aisha Musa', email: 'aisha@healthplus.test', role: 'readonly' },
      // US-1401: a store manager who sees only Ikeja.
      { name: 'Femi Adeyemi', email: 'femi@healthplus.test', role: 'manager', stores: ['Ikeja'] },
    ],
    stores: [{ name: 'Lekki', registers: ['Front counter'] }, { name: 'Ikeja', registers: ['Counter 1'] }],
    salesPerDay: [20, 35],
    categories: ['Prescription', 'Over the counter', 'Vitamins', 'Personal care', 'Baby'],
    products: [
      ['Prescription', 'Amoxicillin 500mg x21', 'RX-AMOX', 350000, 210000, null, 'zero'],
      ['Prescription', 'Metformin 500mg x28', 'RX-METF', 280000, 160000, null, 'zero'],
      ['Prescription', 'Amlodipine 5mg x30', 'RX-AMLO', 320000, 190000, null, 'zero'],
      ['Prescription', 'Artemether/Lumefantrine', 'RX-ACT', 450000, 270000, null, 'zero'],
      ['Over the counter', 'Paracetamol 500mg x16', 'OTC-PARA', 80000, 45000, null, 'zero'],
      ['Over the counter', 'Ibuprofen 200mg x24', 'OTC-IBU', 120000, 70000, null, 'zero'],
      ['Over the counter', 'Oral Rehydration Salts', 'OTC-ORS', 50000, 25000, null, 'zero'],
      ['Over the counter', 'Cough Syrup 100ml', 'OTC-COUGH', 180000, 105000],
      ['Over the counter', 'Antacid Tablets', 'OTC-ANTA', 95000, 52000],
      ['Vitamins', 'Vitamin C 1000mg x30', 'VIT-C', 250000, 140000],
      ['Vitamins', 'Multivitamin x60', 'VIT-MULTI', 520000, 300000],
      ['Vitamins', 'Zinc 50mg x30', 'VIT-ZINC', 180000, 95000],
      ['Personal care', 'Hand Sanitizer 500ml', 'PC-SAN', 150000, 80000],
      ['Personal care', 'Sunscreen SPF50', 'PC-SUN', 650000, 400000],
      ['Personal care', 'Face Masks x50', 'PC-MASK', 300000, 160000],
      ['Baby', 'Baby Diapers x40', 'BABY-DIA', 850000, 600000],
      ['Baby', 'Baby Wipes x80', 'BABY-WIP', 220000, 140000],
    ],
  },
  {
    slug: 'bella-salon', business_name: 'Bella Hair Studio', business_type: 'salon', currency: 'USD', timezone: 'America/New_York', region: 'us-east',
    address: '410 Atlantic Ave, Brooklyn, NY', phone: '+1 555 000 0004', tax_name: 'Sales tax', tax_rate: 8.875, tax_inclusive: false,
    plan_code: 'starter', subscription_status: 'past_due', created_days_ago: 60, suspended: true,
    owner: { name: 'Isabella Romero', email: 'bella@bella-salon.test', pin: '1111' },
    staff: [{ name: 'Maya Chen', email: 'maya@bella-salon.test', role: 'cashier', pin: '3333' }],
    stores: [{ name: 'Brooklyn', registers: ['Front desk'] }],
    salesPerDay: [6, 12],
    stopSalesDaysAgo: 12,
    categories: ['Services', 'Products'],
    products: [
      ['Services', 'Haircut', 'SVC-CUT', 4500, 0],
      ['Services', 'Blow-dry', 'SVC-BLOW', 3500, 0],
      ['Services', 'Colour', 'SVC-COL', 12000, 2500],
      ['Services', 'Braids', 'SVC-BRAID', 18000, 2000],
      ['Products', 'Argan Oil Shampoo', 'PRD-SHAM', 2400, 1100],
      ['Products', 'Leave-in Conditioner', 'PRD-COND', 2200, 1000],
      ['Products', 'Edge Control', 'PRD-EDGE', 1200, 500],
    ],
  },
];

// EP-07: a few regulars per business (fictional names and numbers).
const CUSTOMER_NAMES = {
  GHS: ['Akosua Mensah', 'Kwabena Osei', 'Adwoa Badu', 'Kojo Antwi', 'Afia Sarpong', 'Kweku Appiah', 'Ama Serwaa',
    'Yaw Darko', 'Esi Nyarko', 'Kofi Agyeman', 'Abenaa Frimpong', 'Nii Lamptey'],
  NGN: ['Funke Adeyemi', 'Emeka Nwosu', 'Halima Bello', 'Segun Ogunleye', 'Chiamaka Obi', 'Ibrahim Sani', 'Bisi Alabi',
    'Ifeanyi Okeke', 'Zainab Yusuf', 'Tolu Bankole'],
  USD: ['Jordan Rivera', 'Priya Patel', 'Danielle Brooks', 'Marcus Lee', 'Sofia Alvarez', 'Hannah Kim', 'Andre Williams', 'Leah Cohen'],
};
const PHONE_PREFIX = { GHS: '+233 24 ', NGN: '+234 803 ', USD: '+1 718 ' };
// Loyalty is switched on for the shop and the café; the others can turn it on in Settings.
const LOYALTY = {
  retail: { loyalty_enabled: true, loyalty_points_per_unit: 1, loyalty_point_value_cents: 1, loyalty_min_redeem_points: 100, loyalty_max_redeem_pct: 50 },
  cafe: { loyalty_enabled: true, loyalty_points_per_unit: 2, loyalty_point_value_cents: 1, loyalty_min_redeem_points: 200, loyalty_max_redeem_pct: 100 },
};

const PLATFORM_ADMIN = { name: 'Platform Admin', email: 'admin@tillcloud.test', password: 'admin12345' };

async function reset() {
  await adminPool.query(`TRUNCATE store_override_events, store_product_overrides, custom_domains, ecommerce_sync_log, ecommerce_orders, ecommerce_links, ecommerce_connections, journal_postings, accounting_settings, campaign_messages, campaigns, stock_transfer_lines, stock_transfers, stock_count_lines, stock_counts, impersonation_actions, impersonations, gateway_charges, saas_metrics_daily, momo_webhook_events, momo_requests, table_order_items, kitchen_tickets, table_orders, dining_tables, product_modifier_groups, modifiers, modifier_groups, price_list_items, price_lists, loyalty_ledger, customer_consent_events, customers, sessions, mfa_recovery_codes, roles, purchase_order_lines, purchase_orders, suppliers, stock_movements, stock_levels, password_resets, email_verifications, audit_log, subscription_invoices, held_baskets, cash_movements, payments, sale_lines,
    sales, shifts, products, categories, tax_rates, registers, stores, memberships, tenants, users CASCADE`);
}

function pickWeighted(rand, items) {
  // Earlier products in the list sell more (simple long tail).
  const weights = items.map((_, i) => 1 / Math.sqrt(i + 1));
  const total = weights.reduce((a, b) => a + b, 0);
  let x = rand() * total;
  for (let i = 0; i < items.length; i++) {
    x -= weights[i];
    if (x <= 0) return items[i];
  }
  return items[items.length - 1];
}

async function seedTenant(def, index) {
  const rand = rng(1000 + index * 7919);
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const now = new Date();
  const createdAt = new Date(now.getTime() - def.created_days_ago * 86_400_000);
  const trialEnds = def.subscription_status === 'trialing'
    ? new Date(now.getTime() + def.trial_days_left * 86_400_000)
    : new Date(createdAt.getTime() + 14 * 86_400_000);

  return withAdmin(async (client) => {
    const base = await provisionTenant(client, {
      ...def, owner_name: def.owner.name, email: def.owner.email, password: DEMO_PASSWORD, owner_pin: def.owner.pin,
      store_name: def.stores[0].name, register_name: def.stores[0].registers[0], categories: def.categories,
      trial_ends_at: trialEnds, created_at: createdAt, email_verified: true,
    });
    const tid = base.tenant.id;
    const q = (sql, params) => client.query(sql, params);

    // Staff (a person can belong to several businesses, e.g. the accountant).
    const members = [{ id: base.memberId, role: 'owner', name: def.owner.name }];
    for (const s of def.staff) {
      let user = (await q('SELECT id FROM users WHERE email = $1', [s.email])).rows[0];
      if (!user) {
        user = (await q('INSERT INTO users (email, password_hash, full_name) VALUES ($1, $2, $3) RETURNING id',
          [s.email, passwordHash, s.name])).rows[0];
      }
      const m = (await q(`INSERT INTO memberships (tenant_id, user_id, role, pin_hash, created_at)
                          VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [tid, user.id, s.role, s.pin ? await bcrypt.hash(s.pin, 10) : null, createdAt])).rows[0];
      members.push({ id: m.id, role: s.role, name: s.name, stores: s.stores });
    }
    // US-203: an example custom role for shops (assign it from the Staff screen).
    if (['retail', 'cafe'].includes(def.business_type)) {
      await q(`INSERT INTO roles (tenant_id, name, description, permissions, discount_limit_pct, created_at)
               VALUES ($1, 'Supervisor', 'Senior cashier who can approve refunds and discounts on the shop floor', $2, 25, $3)`,
      [tid, ['approve', 'pos.sell', 'reports.view', 'sales.refund', 'sales.view', 'shift.operate'], createdAt]);
    }
    const sellers = members.filter((m) => ['owner', 'manager', 'cashier'].includes(m.role) && !m.stores);
    const cashiers = sellers.filter((m) => m.role !== 'owner');
    const manager = members.find((m) => m.role === 'manager') || members[0];

    // Stores and registers.
    const registers = [];
    for (const [si, s] of def.stores.entries()) {
      const storeId = si === 0 ? base.storeId
        : (await q('INSERT INTO stores (tenant_id, name, address) VALUES ($1, $2, $3) RETURNING id', [tid, s.name, def.address])).rows[0].id;
      for (const [ri, name] of s.registers.entries()) {
        const id = si === 0 && ri === 0 ? base.registerId
          : (await q('INSERT INTO registers (tenant_id, store_id, name) VALUES ($1, $2, $3) RETURNING id', [tid, storeId, name])).rows[0].id;
        registers.push({ id, storeId, name, busy: si === 0 ? 1 : 0.6 });
      }
      for (const m of members.filter((x) => x.stores?.includes(s.name))) {
        await q('UPDATE memberships SET store_ids = array_append(coalesce(store_ids, \'{}\'), $2) WHERE id = $1', [m.id, storeId]);
      }
    }

    // Taxes.
    const defaultTax = (await q('SELECT * FROM tax_rates WHERE id = $1', [base.taxRateId])).rows[0];
    const taxes = { default: defaultTax };
    for (const t of def.extraTaxes || []) {
      taxes.zero = (await q('INSERT INTO tax_rates (tenant_id, name, rate, inclusive) VALUES ($1, $2, $3, $4) RETURNING *',
        [tid, t.name, t.rate / 100, defaultTax.inclusive])).rows[0];
    }

    // Catalog (with variants for the café).
    const cats = new Map((await q('SELECT id, name FROM categories WHERE tenant_id = $1', [tid])).rows.map((c) => [c.name, c.id]));
    const sellable = [];
    let barcode = 6001000000000 + index * 100000;
    for (const [cat, name, sku, price, cost, variants, taxKey] of def.products) {
      const tax = taxes[taxKey] || defaultTax;
      if (variants) {
        const parent = (await q(
          `INSERT INTO products (tenant_id, category_id, tax_rate_id, name, sku, price_cents, cost_cents, active, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8) RETURNING id`,
          [tid, cats.get(cat), tax.id, name, `${sku}-PARENT`, variants[0][1], variants[0][2], createdAt])).rows[0];
        for (const [vName, vPrice, vCost] of variants) {
          const p = (await q(
            `INSERT INTO products (tenant_id, category_id, tax_rate_id, parent_id, name, variant_name, sku, barcode,
                                   price_cents, cost_cents, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
            [tid, cats.get(cat), tax.id, parent.id, name, vName, `${sku}-${vName[0]}`, String(barcode++), vPrice, vCost, createdAt])).rows[0];
          sellable.push({ ...p, category_name: cat, tax });
        }
      } else {
        const p = (await q(
          `INSERT INTO products (tenant_id, category_id, tax_rate_id, name, sku, barcode, price_cents, cost_cents, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
          [tid, cats.get(cat), tax.id, name, sku, String(barcode++), price, cost, createdAt])).rows[0];
        sellable.push({ ...p, category_name: cat, tax });
      }
    }

    // Customers (US-701) and loyalty rules (US-703). They use their own random
    // stream so the trading history is the same with or without them.
    const crand = rng(5000 + index * 104729);
    const rules = LOYALTY[def.business_type] || null;
    if (rules) {
      await q(`UPDATE tenants SET loyalty_enabled = $2, loyalty_points_per_unit = $3, loyalty_point_value_cents = $4,
                                  loyalty_min_redeem_points = $5, loyalty_max_redeem_pct = $6 WHERE id = $1`,
      [tid, ...Object.values(rules)]);
    }
    const customers = [];
    for (const [ci, name] of (CUSTOMER_NAMES[def.currency] || []).entries()) {
      const local = String(4100000 + Math.floor(crand() * 5899999));
      const phone = `${PHONE_PREFIX[def.currency]}${local.slice(0, 3)} ${local.slice(3)}`;
      const email = ci % 3 === 2 ? '' : `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@example.com`;
      const consent = crand() < 0.55;
      const joined = new Date(createdAt.getTime() + crand() * 5 * 86_400_000);
      const c = (await q(
        `INSERT INTO customers (tenant_id, name, phone, phone_digits, email, marketing_consent, consent_updated_at, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9) RETURNING id`,
        [tid, name, phone, phone.replace(/\D/g, ''), email, consent, consent ? joined : null, members[0].id, joined])).rows[0];
      if (consent) {
        await q(`INSERT INTO customer_consent_events (tenant_id, customer_id, consented, source, member_id, created_at)
                 VALUES ($1, $2, true, 'till', $3, $4)`, [tid, c.id, members[0].id, joined]);
      }
      // Earlier customers in the list are the regulars.
      customers.push({ id: c.id, balance: 0, weight: 1 / (ci + 1) });
    }
    // One customer changed their mind about offers.
    if (customers.length > 3) {
      const c = customers[3];
      const at = new Date(now.getTime() - 4 * 86_400_000);
      await q(`UPDATE customers SET marketing_consent = false, consent_updated_at = $2 WHERE id = $1`, [c.id, at]);
      await q(`INSERT INTO customer_consent_events (tenant_id, customer_id, consented, source, member_id, created_at)
               VALUES ($1, $2, true, 'till', $3, $4), ($1, $2, false, 'customer_request', $3, $5)`,
      [tid, c.id, members[0].id, createdAt, at]);
    }
    const pickCustomer = () => {
      if (!customers.length || crand() > 0.3) return null;
      return pickWeighted(crand, customers);
    };
    const points = async (cust, change, reason, saleId, note, at) => {
      if (!change) return;
      cust.balance += change;
      await q(`INSERT INTO loyalty_ledger (tenant_id, customer_id, sale_id, change, balance_after, reason, note, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [tid, cust.id, saleId, change, cust.balance, reason, note, at]);
    };

    // Trading history: one shift per register per day; today's shifts stay open.
    let receiptSeq = 0;
    const stats = { sales: 0, refunds: 0 };
    const localMidnight = async (daysAgo) => (await q(
      `SELECT ((now() AT TIME ZONE $1)::date - $2::int)::timestamp AT TIME ZONE $1 AS t`, [def.timezone, daysAgo])).rows[0].t;
    const localNowMinutes = (await q(
      `SELECT extract(hour FROM now() AT TIME ZONE $1) * 60 + extract(minute FROM now() AT TIME ZONE $1) AS m`,
      [def.timezone])).rows[0].m;
    const minutes = (d, m) => new Date(d.getTime() + m * 60_000);
    const recentSales = [];

    for (let daysAgo = DAYS; daysAgo >= 0; daysAgo--) {
      if (def.stopSalesDaysAgo && daysAgo < def.stopSalesDaysAgo) break;
      const midnight = await localMidnight(daysAgo);
      const isToday = daysAgo === 0;
      const openMin = 7 * 60 + 30;
      const closeMin = isToday ? Math.min(21 * 60, localNowMinutes - 5) : 21 * 60;
      if (closeMin <= openMin + 30) continue; // too early today for any trade
      const weekend = [0, 6].includes(new Date(midnight.getTime() + 12 * 3_600_000).getUTCDay());

      for (const reg of registers) {
        const opener = cashiers.length ? cashiers[Math.floor(rand() * cashiers.length)] : members[0];
        const float = def.currency === 'NGN' ? 2_000_000 : def.currency === 'USD' ? 15_000 : 20_000;
        const shift = (await q(
          `INSERT INTO shifts (tenant_id, register_id, opened_by, opening_float_cents, opened_at)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`, [tid, reg.id, opener.id, float, minutes(midnight, openMin)])).rows[0];
        let cashNet = 0;
        let movementsOut = 0;

        const [lo, hi] = def.salesPerDay;
        const fullDay = Math.round((lo + rand() * (hi - lo)) * reg.busy * (weekend ? 1.25 : 1));
        const n = Math.max(1, Math.round(fullDay * ((closeMin - openMin) / (21 * 60 - openMin))));
        const times = Array.from({ length: n }, () => {
          // Busier around lunch and after work.
          const peak = rand() < 0.5 ? 12.5 * 60 : 17.5 * 60;
          const t = rand() < 0.6 ? peak + (rand() - 0.5) * 180 : openMin + rand() * (closeMin - openMin);
          return Math.min(closeMin, Math.max(openMin + 2, t));
        }).sort((a, b) => a - b);

        for (const t of times) {
          const soldAt = minutes(midnight, t);
          const seller = rand() < 0.85 ? opener : sellers[Math.floor(rand() * sellers.length)];
          const count = 1 + Math.floor(rand() * rand() * 5);
          const picked = new Map();
          for (let i = 0; i < count; i++) {
            const p = pickWeighted(rand, sellable);
            picked.set(p.id, (picked.get(p.id) || 0) + 1 + (rand() < 0.15 ? 1 : 0));
          }
          const discountPct = rand() < 0.06 ? [5, 10, 15][Math.floor(rand() * 3)] : 0;
          const lines = [...picked].map(([id, qty]) => {
            const p = sellable.find((x) => x.id === id);
            return {
              product_id: p.id, name: p.variant_name ? `${p.name} (${p.variant_name})` : p.name, sku: p.sku,
              category_name: p.category_name, qty, unit_price_cents: p.price_cents, unit_cost_cents: p.cost_cents,
              tax_name: p.tax.name, tax_rate: Number(p.tax.rate), tax_inclusive: p.tax.inclusive,
            };
          });
          const cust = pickCustomer();
          let redeem = 0;
          if (cust && rules && crand() < 0.25) {
            redeem = maxRedeemablePoints(rewardBase(lines, { basket_discount_pct: discountPct }), cust.balance, rules);
          }
          const basket = computeBasket(lines, { basket_discount_pct: discountPct,
            reward_cents: Math.round(redeem * (rules?.loyalty_point_value_cents || 0)) });
          const earned = cust ? pointsEarned(basket.total_cents, rules) : 0;
          const r = rand();
          const method = r < 0.5 ? 'cash' : r < 0.78 ? 'card' : def.currency === 'USD' ? 'card' : 'mobile_money';
          let tendered = basket.total_cents;
          if (method === 'cash') {
            const note = def.currency === 'NGN' ? 100_000 : def.currency === 'USD' ? 500 : 1_000;
            tendered = Math.ceil(basket.total_cents / note) * note;
          }
          const settled = settlePayments(basket.total_cents, [{ method, amount_cents: tendered }]);
          receiptSeq++;
          const approvedBy = discountPct > 10 && seller.role === 'cashier' ? manager.id : null;
          const sale = (await q(
            `INSERT INTO sales (tenant_id, store_id, register_id, shift_id, cashier_id, approved_by, receipt_no,
                                idempotency_key, subtotal_cents, discount_cents, tax_cents, total_cents, sold_at, created_at,
                                customer_id, points_earned, points_redeemed, loyalty_discount_cents)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$14,$15,$16,$17) RETURNING id`,
            [tid, reg.storeId, reg.id, shift.id, seller.id, approvedBy, `R${String(receiptSeq).padStart(6, '0')}`,
              crypto.randomUUID(), basket.subtotal_cents, basket.discount_cents, basket.tax_cents, basket.total_cents, soldAt,
              cust?.id || null, earned, redeem, basket.reward_cents])).rows[0];
          if (cust) {
            await points(cust, -redeem, 'redeem', sale.id, '', soldAt);
            await points(cust, earned, 'earn', sale.id, '', soldAt);
          }
          const lineIds = [];
          for (const l of basket.lines) {
            lineIds.push((await q(
              `INSERT INTO sale_lines (tenant_id, sale_id, product_id, name, sku, category_name, qty, unit_price_cents,
                                       unit_cost_cents, discount_cents, tax_name, tax_rate, tax_inclusive, tax_cents, total_cents)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
              [tid, sale.id, l.product_id, l.name, l.sku, l.category_name, l.qty, l.unit_price_cents, l.unit_cost_cents,
                l.discount_cents, l.tax_name, l.tax_rate, l.tax_inclusive, l.tax_cents, l.total_cents])).rows[0].id);
          }
          for (const p of settled.payments) {
            await q(`INSERT INTO payments (tenant_id, sale_id, method, amount_cents, change_cents, reference)
                     VALUES ($1,$2,$3,$4,$5,$6)`,
            [tid, sale.id, p.method, p.amount_cents, p.change_cents,
              p.method === 'cash' ? '' : `MOCK-${p.method === 'card' ? 'CARD' : 'MOMO'}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`]);
            if (p.method === 'cash') cashNet += p.amount_cents - p.change_cents;
          }
          stats.sales++;
          recentSales.push({ id: sale.id, at: soldAt });

          // ~2% of sales get a partial refund a little later the same shift.
          if (rand() < 0.02) {
            const l = basket.lines[0];
            const share = (c) => -Math.round(c / l.qty);
            receiptSeq++;
            const refundAt = minutes(soldAt, 20 + rand() * 60);
            const refund = (await q(
              `INSERT INTO sales (tenant_id, store_id, register_id, shift_id, cashier_id, approved_by, kind, original_sale_id,
                                  receipt_no, idempotency_key, subtotal_cents, discount_cents, tax_cents, total_cents, note,
                                  sold_at, created_at, customer_id)
               VALUES ($1,$2,$3,$4,$5,$6,'refund',$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$16) RETURNING id`,
              [tid, reg.storeId, reg.id, shift.id, seller.id, manager.id, sale.id, `R${String(receiptSeq).padStart(6, '0')}`,
                crypto.randomUUID(), -l.unit_price_cents, share(l.discount_cents), share(l.tax_cents), share(l.total_cents),
                ['Damaged item', 'Customer changed mind', 'Wrong item'][Math.floor(rand() * 3)], refundAt, cust?.id || null])).rows[0];
            // US-703: the same proportional reversal the till makes.
            if (cust && (earned || redeem)) {
              const share = l.unit_price_cents / basket.subtotal_cents;
              const giveBack = Math.round(redeem * share);
              const takeBack = Math.round(earned * share);
              const no = `R${String(receiptSeq).padStart(6, '0')}`;
              await points(cust, giveBack, 'refund', refund.id, `${no}: points used`, refundAt);
              await points(cust, -takeBack, 'refund', refund.id, `${no}: points earned`, refundAt);
              await q('UPDATE sales SET points_earned_reversed = $2, points_redeemed_returned = $3 WHERE id = $1', [sale.id, takeBack, giveBack]);
            }
            await q(
              `INSERT INTO sale_lines (tenant_id, sale_id, product_id, original_line_id, name, sku, category_name, qty,
                                       unit_price_cents, unit_cost_cents, discount_cents, tax_name, tax_rate, tax_inclusive,
                                       tax_cents, total_cents)
               VALUES ($1,$2,$3,$4,$5,$6,$7,-1,$8,$9,$10,$11,$12,$13,$14,$15)`,
              [tid, refund.id, l.product_id, lineIds[0], l.name, l.sku, l.category_name, l.unit_price_cents, l.unit_cost_cents,
                share(l.discount_cents), l.tax_name, l.tax_rate, l.tax_inclusive, share(l.tax_cents), share(l.total_cents)]);
            await q(`INSERT INTO payments (tenant_id, sale_id, method, amount_cents, reference) VALUES ($1,$2,'cash',$3,$4)`,
              [tid, refund.id, share(l.total_cents), 'REFUND']);
            cashNet += share(l.total_cents);
            await q(`INSERT INTO audit_log (tenant_id, member_id, actor_name, action, entity, entity_id, details, created_at)
                     VALUES ($1,$2,$3,'sale.refunded','sale',$4,$5,$6)`,
            [tid, seller.id, seller.name, sale.id, { refund_id: refund.id, total_cents: share(l.total_cents) }, refundAt]);
            stats.refunds++;
          }
        }

        // Occasional paid-out and a mid-day cash drop.
        if (rand() < 0.3) {
          const amt = Math.round(float * (0.1 + rand() * 0.3));
          await q(`INSERT INTO cash_movements (tenant_id, shift_id, type, amount_cents, reason, created_by, approved_by, created_at)
                   VALUES ($1,$2,'paid_out',$3,$4,$5,$6,$7)`,
          [tid, shift.id, amt, ['Cleaning supplies', 'Delivery tip', 'Petty cash: water'][Math.floor(rand() * 3)],
            opener.id, manager.id, minutes(midnight, openMin + 240)]);
          movementsOut += amt;
        }
        if (cashNet > float * 3) {
          const amt = Math.round(cashNet / 2);
          await q(`INSERT INTO cash_movements (tenant_id, shift_id, type, amount_cents, reason, created_by, created_at)
                   VALUES ($1,$2,'cash_drop',$3,'Mid-day safe drop',$4,$5)`, [tid, shift.id, amt, opener.id, minutes(midnight, 14 * 60)]);
          movementsOut += amt;
        }

        if (!isToday) {
          const expected = float + cashNet - movementsOut;
          const variance = rand() < 0.8 ? 0 : Math.round((rand() - 0.6) * float * 0.05);
          await q(`UPDATE shifts SET closed_at = $1, closed_by = $2, expected_cash_cents = $3, counted_cash_cents = $4 WHERE id = $5`,
            [minutes(midnight, 21 * 60 + 10), opener.id, expected, expected + variance, shift.id]);
        }
      }
    }
    await q('UPDATE tenants SET receipt_seq = $1 WHERE id = $2', [receiptSeq, tid]);
    for (const c of customers) {
      await q('UPDATE customers SET points_balance = $2 WHERE id = $1', [c.id, c.balance]);
    }

    // Mobile money (US-503): the last two weeks' mobile money payments went through
    // the provider (request, approval, webhook); a few requests were declined
    // or never answered, and one customer paid but the sale was not finished.
    if (def.currency !== 'USD') {
      const recent = (await q(
        `SELECT p.id, p.amount_cents, s.id AS sale_id, s.store_id, s.register_id, s.cashier_id, s.sold_at
           FROM payments p JOIN sales s ON s.id = p.sale_id
          WHERE s.tenant_id = $1 AND p.method = 'mobile_money' AND s.kind = 'sale' AND s.sold_at > now() - interval '15 days'`, [tid])).rows;
      const network = () => (def.currency === 'NGN' ? ['MTN', 'Airtel'] : ['MTN', 'Telecel', 'AirtelTigo'])[Math.floor(crand() * (def.currency === 'NGN' ? 2 : 3))];
      const phone = () => `${PHONE_PREFIX[def.currency]}${String(4100000 + Math.floor(crand() * 5899999)).replace(/(\d{3})(\d{4})/, '$1 $2')}`;
      const momo = async (r, status, saleId, reason = '') => (await q(
        `INSERT INTO momo_requests (tenant_id, store_id, register_id, provider, network, provider_ref, phone, amount_cents, currency,
                                    status, failure_reason, sale_id, created_by, created_at, confirmed_at, updated_at)
         VALUES ($1, $2, $3, 'mock_momo', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $13) RETURNING id, provider_ref`,
        [tid, r.store_id, r.register_id, network(), `MOMO-${crypto.randomBytes(6).toString('hex').toUpperCase()}`, phone(), r.amount_cents,
          def.currency, status, reason, saleId, r.cashier_id, new Date(r.sold_at.getTime() - 40_000),
          status === 'successful' ? new Date(r.sold_at.getTime() - 5_000) : null])).rows[0];
      for (const r of recent) {
        const m = await momo(r, 'successful', r.sale_id);
        await q('UPDATE payments SET momo_request_id = $1, reference = $2 WHERE id = $3', [m.id, m.provider_ref, r.id]);
      }
      for (const [i, r] of recent.slice(0, 4).entries()) {
        await momo({ ...r, sold_at: new Date(r.sold_at.getTime() - 120_000) }, i < 3 ? 'failed' : 'expired', null,
          i < 3 ? 'The customer declined the payment' : 'The customer did not approve in time');
      }
      if (recent[5]) await momo({ ...recent[5], sold_at: new Date(recent[5].sold_at.getTime() + 3_600_000) }, 'successful', null);
    }

    // Offline cards (US-903): the shop and the café accept cards offline up to
    // a limit; one card taken offline yesterday was declined when charged.
    if (['retail', 'cafe'].includes(def.business_type)) {
      await q('UPDATE tenants SET offline_card_limit_cents = $2 WHERE id = $1', [tid, def.business_type === 'retail' ? 20_000 : 15_000]);
      const p = (await q(
        `SELECT p.id, p.sale_id FROM payments p JOIN sales s ON s.id = p.sale_id
          WHERE s.tenant_id = $1 AND p.method = 'card' AND s.kind = 'sale' AND p.amount_cents < 15000
            AND s.sold_at BETWEEN now() - interval '30 hours' AND now() - interval '20 hours'
          ORDER BY s.sold_at LIMIT 1`, [tid])).rows[0];
      if (p) {
        await q('UPDATE sales SET offline = true WHERE id = $1', [p.sale_id]);
        await q(`UPDATE payments SET capture_status = 'failed', capture_attempts = 1, reference = 'OFFLINE-CARD',
                        capture_error = 'The card was declined when the payment was captured' WHERE id = $1`, [p.id]);
      }
    }

    // Register heartbeats (US-904): tills with an open shift reported in a
    // moment ago, except the café's Patio till, which went quiet with 3
    // offline sales on it (managers were alerted).
    await q(`UPDATE registers r SET last_seen_at = now() - (random() * interval '50 seconds'),
                    last_seen_by = (SELECT opened_by FROM shifts sh WHERE sh.register_id = r.id AND sh.closed_at IS NULL LIMIT 1)
              WHERE r.tenant_id = $1 AND EXISTS (SELECT 1 FROM shifts sh WHERE sh.register_id = r.id AND sh.closed_at IS NULL)`, [tid]);
    if (def.business_type === 'cafe') {
      await q(`UPDATE registers SET last_seen_at = now() - interval '47 minutes', queued_sales = 3,
                      silence_alerted_at = now() - interval '17 minutes' WHERE tenant_id = $1 AND name = 'Patio'`, [tid]);
    }

    // Webhooks (US-1002): the bookshop once fed its online store's stock
    // from TillCloud. The endpoint is switched off so the demo never calls
    // out, but its delivery log shows successes, a retry and a failure.
    if (def.business_type === 'retail') {
      const ep = (await q(`INSERT INTO webhook_endpoints (tenant_id, url, description, events, secret_enc, active, created_at)
         VALUES ($1, 'https://shop.example.com/hooks/tillcloud', 'Online store stock sync', ARRAY['stock.changed', 'sale.created'], $2, false,
                 now() - interval '20 days') RETURNING id`, [tid, encryptSecret(`whsec_${crypto.randomBytes(24).toString('base64url')}`)])).rows[0];
      const hist = [
        ['sale.created', 'succeeded', 1, 200, '', '3 days'], ['stock.changed', 'succeeded', 1, 200, '', '3 days'],
        ['stock.changed', 'succeeded', 3, 200, '', '2 days'], ['sale.created', 'failed', 6, 502, 'HTTP 502', '2 days'],
        ['stock.changed', 'failed', 6, null, 'No answer within 10 s', '1 day'],
      ];
      for (const [type, status, attempts, code, err, ago] of hist) {
        const id = crypto.randomUUID();
        await q(`INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event_id, event_type, payload, status, attempts, last_status_code,
                   last_error, last_duration_ms, created_at, delivered_at, next_attempt_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() - $11::interval,
                   CASE WHEN $6::text = 'succeeded' THEN now() - $11::interval END, now() - $11::interval)`,
        [tid, ep.id, id, type, JSON.stringify({ id, type, business_id: tid, data: {} }), status, attempts, code, err,
          err.startsWith('No answer') ? 10000 : 180, ago]);
      }
    }

    // Privacy requests (US-1205): at the bookshop, a regular asked for a
    // copy of their data (identity checked, due in 3 weeks), and a request
    // from someone the shop holds nothing about was rejected.
    if (def.business_type === 'retail') {
      const regular = (await q('SELECT id, name, email, phone FROM customers WHERE tenant_id = $1 ORDER BY created_at LIMIT 1', [tid])).rows[0];
      if (regular) {
        await q(`INSERT INTO data_requests (tenant_id, kind, customer_id, subject_name, subject_contact, channel, identity_verified, note,
                                            received_at, due_at)
                 VALUES ($1, 'access', $2, $3, $4, 'email', true, 'Asked by email; confirmed with a code sent to the phone on file',
                         now() - interval '9 days', now() + interval '21 days')`,
        [tid, regular.id, regular.name, regular.email || regular.phone]);
      }
      await q(`INSERT INTO data_requests (tenant_id, kind, subject_name, subject_contact, channel, status, outcome, received_at, due_at, completed_at)
               VALUES ($1, 'deletion', 'Kwesi Mensah', '+233 24 555 0199', 'phone', 'rejected',
                       '{"reason": "No customer record with this name or phone number"}', now() - interval '40 days', now() - interval '10 days',
                       now() - interval '38 days')`, [tid]);
    }

    // Price lists (US-306), set up after the trading history above: trade
    // prices at the bookshop for two bulk buyers (schools), and dearer airport prices
    // at the café's Airport City store.
    const priceList = async (name, description, factor) => {
      const list = (await q(`INSERT INTO price_lists (tenant_id, name, description) VALUES ($1, $2, $3) RETURNING id`,
        [tid, name, description])).rows[0];
      for (const p of sellable) {
        const price = Math.round((p.price_cents * factor) / 10) * 10;
        await q(`INSERT INTO price_list_items (tenant_id, price_list_id, product_id, price_cents) VALUES ($1, $2, $3, $4)`,
          [tid, list.id, p.id, price]);
      }
      return list.id;
    };
    if (def.business_type === 'retail') {
      const trade = await priceList('Schools & churches', 'Bulk buyers: schools, churches and reading clubs', 0.9);
      await q('UPDATE customers SET price_list_id = $1 WHERE id = ANY($2::uuid[])', [trade, customers.slice(-2).map((c) => c.id)]);
    }
    // Modifiers (US-305) on the café menu.
    if (def.business_type === 'cafe') {
      const milky = sellable.filter((p) => ['Latte', 'Cappuccino', 'Mocha', 'Iced Latte', 'Chai Latte'].includes(p.name));
      const coffee = sellable.filter((p) => p.category_name === 'Coffee' || p.name === 'Iced Latte');
      const hot = sellable.filter((p) => ['Coffee', 'Tea'].includes(p.category_name));
      const group = async (name, required, multiple, options, attach, order) => {
        const g = (await q(`INSERT INTO modifier_groups (tenant_id, name, required, multiple, sort_order) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [tid, name, required, multiple, order])).rows[0];
        for (const [i, [oName, cents]] of options.entries()) {
          await q('INSERT INTO modifiers (tenant_id, group_id, name, price_cents, sort_order) VALUES ($1, $2, $3, $4, $5)', [tid, g.id, oName, cents, i]);
        }
        for (const p of attach) {
          await q('INSERT INTO product_modifier_groups (tenant_id, product_id, group_id) VALUES ($1, $2, $3)', [tid, p.id, g.id]);
        }
      };
      await group('Milk', true, false, [['Whole milk', 0], ['Skimmed', 0], ['Oat', 500], ['Almond', 500]], milky, 1);
      await group('Sugar', false, false, [['No sugar', 0], ['1 sugar', 0], ['2 sugars', 0], ['Honey', 300]], hot, 2);
      await group('Extras', false, true, [['Extra shot', 600], ['Vanilla syrup', 400], ['Caramel syrup', 400], ['Whipped cream', 300]], coffee, 3);

      // Table service (US-409): tables at both stores, and one table mid-meal
      // with its drinks done and breakfast waiting in the kitchen.
      const storeRows = (await q('SELECT id, name FROM stores WHERE tenant_id = $1 ORDER BY created_at', [tid])).rows;
      const tableIds = {};
      for (const st of storeRows) {
        const layout = st.name === 'East Legon'
          ? [...[1, 2, 3, 4, 5, 6].map((n) => [`T${n}`, 'Inside', n <= 4 ? 2 : 4]), ...[1, 2, 3, 4].map((n) => [`P${n}`, 'Patio', 4])]
          : [1, 2, 3, 4].map((n) => [`T${n}`, 'Inside', 2]);
        for (const [i, [name, area, seats]] of layout.entries()) {
          tableIds[`${st.name}/${name}`] = (await q(
            `INSERT INTO dining_tables (tenant_id, store_id, name, area, seats, sort_order) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
            [tid, st.id, name, area, seats, i])).rows[0].id;
        }
      }
      const eastLegon = storeRows.find((st) => st.name === 'East Legon');
      const waiter = cashiers[0] || members[0];
      const opened = new Date(now.getTime() - 25 * 60_000);
      const order = (await q(
        `INSERT INTO table_orders (tenant_id, store_id, table_id, guests, opened_by, opened_at) VALUES ($1, $2, $3, 2, $4, $5) RETURNING id`,
        [tid, eastLegon.id, tableIds['East Legon/P2'], waiter.id, opened])).rows[0];
      const byName = (n) => sellable.find((p) => `${p.name}${p.variant_name ? ` (${p.variant_name})` : ''}` === n);
      const addItem = async (name, course, status, ticketId, note = '') => {
        const p = byName(name);
        await q(`INSERT INTO table_order_items (tenant_id, order_id, product_id, name, qty, course, status, ticket_id, note, added_by, created_at)
                 VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, $10)`, [tid, order.id, p.id, name, course, status, ticketId, note, waiter.id, opened]);
      };
      const ticket = async (number, course, status, firedMinsAgo) => (await q(
        `INSERT INTO kitchen_tickets (tenant_id, store_id, order_id, number, course, status, fired_by, fired_at, done_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [tid, eastLegon.id, order.id, number, course, status, waiter.id, new Date(now.getTime() - firedMinsAgo * 60_000),
          status === 'done' ? new Date(now.getTime() - 15 * 60_000) : null])).rows[0].id;
      const drinks = await ticket(1, 1, 'done', 22);
      await addItem('Americano (Large)', 1, 'served', drinks);
      await addItem('Fresh Pineapple Juice', 1, 'served', drinks);
      const food = await ticket(2, 2, 'new', 6);
      await addItem('Egg & Avocado Toast', 2, 'fired', food, 'No chilli');
      await addItem('Waakye Bowl', 2, 'fired', food);
      await addItem('Chocolate Muffin', 3, 'held', null);
      await q('UPDATE tenants SET ticket_seq = 2 WHERE id = $1', [tid]);
    }
    if (def.business_type === 'cafe') {
      const airport = await priceList('Airport', 'Airport City store prices', 1.1);
      await q(`UPDATE stores SET price_list_id = $1 WHERE tenant_id = $2 AND name = 'Airport City'`, [airport, tid]);
    }

    if (def.subscription_status === 'active' || def.subscription_status === 'past_due') {
      const plan = (await q('SELECT * FROM plans WHERE code = $1', [def.plan_code])).rows[0];
      for (let m = Math.floor(def.created_days_ago / 30); m >= 0; m--) {
        const start = new Date(trialEnds.getTime() + (Math.floor(def.created_days_ago / 30) - m) * 30 * 86_400_000);
        if (start > now) break;
        const failed = def.subscription_status === 'past_due' && m === 0;
        await q(`INSERT INTO subscription_invoices (tenant_id, plan_code, amount_cents, subtotal_cents, status, period_start, period_end, reference, created_at, kind, lines)
                 VALUES ($1, $2, $3, $3, $4, $5::date, $5::date + interval '1 month', $6, $5, $7, $8)`,
        [tid, plan.code, plan.price_cents, failed ? 'uncollectible' : 'paid', start, failed ? 'No charge' : `MOCK-SUB-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
          m === Math.floor(def.created_days_ago / 30) ? 'new' : 'renewal',
          JSON.stringify([{ description: `${plan.name} plan, one month`, amount_cents: plan.price_cents }])]);
      }
      await q(`UPDATE subscription_invoices SET paid_at = created_at WHERE tenant_id = $1 AND status = 'paid'`, [tid]);
      if (def.subscription_status === 'past_due') {
        // US-1105: dunning ran its course (3 retries) before the suspension below.
        await q(`UPDATE subscription_invoices SET status = 'uncollectible', paid_at = NULL, reference = 'No charge', attempts = 4,
                        last_error = 'Card declined: insufficient funds'
                  WHERE id = (SELECT id FROM subscription_invoices WHERE tenant_id = $1 ORDER BY period_start DESC LIMIT 1)`, [tid]);
        await q("UPDATE tenants SET past_due_since = now() - interval '9 days' WHERE id = $1", [tid]);
      }
      if (def.slug === 'healthplus') {
        // US-1105: this month's charge failed yesterday and is being retried.
        await q(`UPDATE subscription_invoices SET status = 'failed', attempts = 1, paid_at = NULL, reference = 'No charge',
                        last_error = 'Card expired', next_retry_at = now() + interval '2 days'
                  WHERE id = (SELECT id FROM subscription_invoices WHERE tenant_id = $1 ORDER BY period_start DESC LIMIT 1)`, [tid]);
        await q("UPDATE tenants SET subscription_status = 'past_due', past_due_since = now() - interval '1 day' WHERE id = $1", [tid]);
      }
      // US-1104: the current billing period is the latest invoice's.
      await q(`UPDATE tenants t SET current_period_start = i.period_start, current_period_end = i.period_end
                 FROM (SELECT period_start, period_end FROM subscription_invoices WHERE tenant_id = $1 ORDER BY period_start DESC LIMIT 1) i
                WHERE t.id = $1`, [tid]);
    }
    if (def.suspended) {
      await q("UPDATE tenants SET status = 'suspended' WHERE id = $1", [tid]);
      await q(`INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details)
               VALUES ($1, 'Platform: Platform Admin', 'tenant.suspended', 'tenant', $3, $2)`,
      [tid, { reason: 'Subscription unpaid after dunning' }, String(tid)]);
    }

    // A few illustrative audit entries.
    const last = recentSales.at(-1);
    if (last) {
      await q(`INSERT INTO audit_log (tenant_id, member_id, actor_name, action, entity, entity_id, details, created_at)
               VALUES ($1, $2, $3, 'product.price_changed', 'product', $4, $5, $6)`,
      [tid, manager.id, manager.name, sellable[0].id,
        { price_cents: { from: Math.round(sellable[0].price_cents * 0.9), to: sellable[0].price_cents } },
        new Date(now.getTime() - 3 * 86_400_000)]);
      await q(`INSERT INTO audit_log (tenant_id, member_id, actor_name, action, entity, entity_id, details, created_at)
               VALUES ($1, $2, $3, 'basket.voided', 'register', $4, $5, $6)`,
      [tid, cashiers[0]?.id || members[0].id, cashiers[0]?.name || members[0].name, registers[0].id,
        { reason: 'Customer left', total_cents: sellable[1].price_cents * 2 }, new Date(now.getTime() - 86_400_000)]);
    }

    // Inventory (US-601, US-603). Shops and pharmacies count stock; café drinks
    // are made to order and salon services are not stock, so they are untracked.
    // Quantities come from a stock take yesterday; a few items are deliberately
    // low or out so the alerts have something to show.
    const tracksStock = ['retail', 'pharmacy'].includes(def.business_type);
    await q('UPDATE products SET track_stock = $2 WHERE tenant_id = $1', [tid, tracksStock]);
    let stocked = 0;
    if (tracksStock) {
      const storeIds = [...new Set(registers.map((r) => r.storeId))];
      const countedAt = new Date(now.getTime() - 86_400_000);
      for (const [pi, p] of sellable.entries()) {
        const reorderPoint = 5 + Math.floor(rand() * 10);
        await q('UPDATE products SET reorder_point = $2, reorder_qty = $3 WHERE id = $1',
          [p.id, reorderPoint, reorderPoint * 4]);
        for (const [si, storeId] of storeIds.entries()) {
          let qty = reorderPoint + 4 + Math.floor(rand() * 50);
          if (si === 0 && pi % 7 === 3) qty = Math.max(1, reorderPoint - 2); // low
          if (si === 0 && pi === 5) qty = 0; // out of stock
          await q('INSERT INTO stock_levels (tenant_id, store_id, product_id, qty, updated_at) VALUES ($1, $2, $3, $4, $5)',
            [tid, storeId, p.id, qty, countedAt]);
          if (qty) {
            await q(`INSERT INTO stock_movements (tenant_id, store_id, product_id, change, qty_after, reason, note, member_id, created_at)
                     VALUES ($1, $2, $3, $4, $4, 'count', 'Stock take', $5, $6)`,
            [tid, storeId, p.id, qty, manager.id, countedAt]);
          }
          stocked++;
        }
      }
    }

    // Purchasing (US-604): two suppliers and a few orders at the first store,
    // one already received, one sent and due tomorrow, one still a draft.
    let orders = 0;
    if (tracksStock) {
      const SUPPLIERS = {
        retail: [['Accra Book Distributors', 'Kwesi Boateng', 'orders@accra-books.test', '+233 30 555 0101'],
          ['Osu Stationery Wholesale', 'Efe Asante', 'sales@osu-stationery.test', '+233 30 555 0144']],
        pharmacy: [['MedSupply Nigeria', 'Bola Adeyemi', 'orders@medsupply.test', '+234 1 555 0199'],
          ['VitaHealth Distributors', 'Ifeoma Obi', 'trade@vitahealth.test', '+234 1 555 0123']],
      }[def.business_type];
      const supplierIds = [];
      for (const [name, contact, email, phone] of SUPPLIERS) {
        supplierIds.push((await q(
          `INSERT INTO suppliers (tenant_id, name, contact_name, email, phone, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [tid, name, contact, email, phone, createdAt])).rows[0].id);
      }
      const day = (n) => new Date(now.getTime() + n * 86_400_000);
      const low = (await q(
        `SELECT p.* FROM products p JOIN stock_levels sl ON sl.product_id = p.id AND sl.store_id = $2
          WHERE p.tenant_id = $1 AND sl.qty <= p.reorder_point ORDER BY p.name`, [tid, registers[0].storeId])).rows;
      const plans = [
        { status: 'received', supplier: 0, created: day(-12), sent: day(-12), received: day(-10), items: sellable.slice(0, 4) },
        { status: 'sent', supplier: 1, created: day(-2), sent: day(-2), expected: day(1), items: low.slice(0, 3) },
        { status: 'draft', supplier: 0, created: day(0), items: sellable.slice(8, 10) },
      ];
      for (const plan of plans) {
        if (!plan.items.length) continue;
        orders++;
        const po = (await q(
          `INSERT INTO purchase_orders (tenant_id, po_number, supplier_id, store_id, status, expected_on, created_by,
                                        sent_at, received_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10) RETURNING id`,
          [tid, `PO-${String(orders).padStart(4, '0')}`, supplierIds[plan.supplier], registers[0].storeId, plan.status,
            plan.expected ? plan.expected.toISOString().slice(0, 10) : null, manager.id, plan.sent || null,
            plan.received || null, plan.created])).rows[0];
        for (const p of plan.items) {
          const qty = p.reorder_qty || 24;
          await q(
            `INSERT INTO purchase_order_lines (tenant_id, purchase_order_id, product_id, qty_ordered, qty_received, unit_cost_cents)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [tid, po.id, p.id, qty, plan.status === 'received' ? qty : 0, p.cost_cents]);
        }
      }
      await q('UPDATE tenants SET po_seq = $2 WHERE id = $1', [tid, orders]);
    }

    return { slug: def.slug, ...stats, products: sellable.length, registers: registers.length, staff: members.length, stocked, orders };
  });
}

export async function seed({ resetFirst = false } = {}) {
  await migrate();
  if (resetFirst) {
    console.log('[seed] wiping existing data');
    await reset();
  } else {
    const existing = (await adminPool.query('SELECT slug FROM tenants WHERE slug = ANY($1)', [TENANTS.map((t) => t.slug)])).rows;
    if (existing.length) {
      console.log(`[seed] demo tenants already exist (${existing.map((r) => r.slug).join(', ')}). Use --reset to reload.`);
      return;
    }
  }
  await adminPool.query(
    `INSERT INTO users (email, password_hash, full_name, is_platform_admin) VALUES ($1, $2, $3, true)
     ON CONFLICT (email) DO UPDATE SET is_platform_admin = true`,
    [PLATFORM_ADMIN.email, await bcrypt.hash(PLATFORM_ADMIN.password, 10), PLATFORM_ADMIN.name]);

  for (const [i, def] of TENANTS.entries()) {
    const started = Date.now();
    const r = await seedTenant(def, i);
    console.log(`[seed] ${r.slug}: ${r.sales} sales, ${r.refunds} refunds, ${r.products} products, ` +
      `${r.registers} registers, ${r.staff} staff, ${r.stocked} stock levels, ${r.orders} purchase orders (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  }

  // US-1106: the payment provider's record of every subscription charge, plus
  // one charge that has no paid invoice (the app failed after charging), which
  // the reconciliation report flags. Then 180 days of daily metrics.
  await adminPool.query(`INSERT INTO gateway_charges (reference, tenant_id, amount_cents, description, created_at)
    SELECT reference, tenant_id, amount_cents, kind || ' ' || plan_code, paid_at FROM subscription_invoices
     WHERE status = 'paid' AND amount_cents > 0`);
  await adminPool.query(`INSERT INTO gateway_charges (reference, tenant_id, amount_cents, description, created_at)
    SELECT 'MOCK-SUB-0RPHAN01', id, 7900, 'renewal growth', now() - interval '6 days' FROM tenants WHERE slug = 'ama-cafe'`);
  // US-1304: the café is a pilot for scheduled report emails (normally Enterprise only).
  await adminPool.query(`INSERT INTO feature_flag_overrides (flag_key, tenant_id, enabled, note, set_by)
    SELECT 'scheduled_reports', id, true, 'Pilot customer for scheduled reports', $1 FROM tenants WHERE slug = 'ama-cafe'
    ON CONFLICT DO NOTHING`, [PLATFORM_ADMIN.name]);

  // US-605: a completed month-end count at HealthPlus's first store (two items
  // short, one over), and a cycle count in progress at its second store.
  await withAdmin(async (c) => {
    const stores = (await c.query(
      `SELECT s.id, s.tenant_id, m.id AS member_id FROM stores s JOIN tenants t ON t.id = s.tenant_id
         JOIN memberships m ON m.tenant_id = t.id AND m.role = 'owner' WHERE t.slug = 'healthplus' ORDER BY s.created_at`)).rows;
    if (!stores.length) return;
    const stocked = (st) => c.query(
      `SELECT p.id, p.cost_cents, p.category_id, coalesce(sl.qty, 0) AS qty FROM products p
         LEFT JOIN stock_levels sl ON sl.product_id = p.id AND sl.store_id = $2
        WHERE p.tenant_id = $1 AND p.track_stock AND p.active AND NOT EXISTS (SELECT 1 FROM products v WHERE v.parent_id = p.id)
        ORDER BY p.name`, [st.tenant_id, st.id]);
    const [first, second] = stores;
    const done = (await c.query(
      `INSERT INTO stock_counts (tenant_id, store_id, name, kind, blind, status, started_by, started_at, completed_by, completed_at, uncounted)
       VALUES ($1, $2, 'Month-end count', 'full', true, 'completed', $3, now() - interval '5 days 3 hours', $3, now() - interval '5 days', 'unchanged')
       RETURNING id`, [first.tenant_id, first.id, first.member_id])).rows[0];
    const items = (await stocked(first)).rows;
    for (const [i, p] of items.entries()) {
      const diff = i === 1 ? -2 : i === 3 ? -1 : i === 4 ? 1 : 0;
      const expected = Math.max(p.qty - diff, 0);
      await c.query(
        `INSERT INTO stock_count_lines (tenant_id, count_id, product_id, expected_qty, counted_qty, unit_cost_cents, counted_by, counted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now() - interval '5 days 1 hour')`,
        [first.tenant_id, done.id, p.id, expected, expected + diff, p.cost_cents, first.member_id]);
      if (diff && expected + diff >= 0) {
        await c.query(
          `INSERT INTO stock_movements (tenant_id, store_id, product_id, change, qty_after, reason, note, member_id, created_at)
           VALUES ($1, $2, $3, $4, $5, 'count', 'Month-end count', $6, now() - interval '5 days')`,
          [first.tenant_id, first.id, p.id, diff, expected + diff, first.member_id]);
      }
    }
    if (second) {
      const cyc = (await stocked(second)).rows.slice(0, 6);
      if (!cyc.length) return;
      const open = (await c.query(
        `INSERT INTO stock_counts (tenant_id, store_id, name, kind, blind, started_by, started_at)
         VALUES ($1, $2, 'Weekly spot check', 'cycle', true, $3, now() - interval '40 minutes') RETURNING id`,
        [second.tenant_id, second.id, second.member_id])).rows[0];
      for (const [i, p] of cyc.entries()) {
        await c.query(
          `INSERT INTO stock_count_lines (tenant_id, count_id, product_id, expected_qty, counted_qty, unit_cost_cents, counted_by, counted_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [second.tenant_id, open.id, p.id, i < 3 ? p.qty : null, i < 3 ? Math.max(p.qty - (i === 2 ? 1 : 0), 0) : null, p.cost_cents,
            i < 3 ? second.member_id : null, i < 3 ? new Date(Date.now() - 20 * 60_000) : null]);
      }
    }
  });

  // US-606: HealthPlus moved stock between its two stores: one transfer received
  // last week (one item short), one dispatched this morning and still in transit.
  await withAdmin(async (c) => {
    const [a, b] = (await c.query(
      `SELECT s.id, s.name, s.tenant_id, m.id AS member_id FROM stores s JOIN tenants t ON t.id = s.tenant_id
         JOIN memberships m ON m.tenant_id = t.id AND m.role = 'owner' WHERE t.slug = 'healthplus' ORDER BY s.created_at`)).rows;
    if (!b) return;
    const items = (await c.query(
      `SELECT p.id, p.cost_cents, coalesce(sl.qty, 0) AS qty FROM products p
         LEFT JOIN stock_levels sl ON sl.product_id = p.id AND sl.store_id = $2
        WHERE p.tenant_id = $1 AND p.track_stock AND p.active AND coalesce(sl.qty, 0) >= 8 ORDER BY p.name LIMIT 5`, [a.tenant_id, a.id])).rows;
    if (items.length < 5) return;
    const move = async (store, p, change, reason, note, transferId, at) => {
      const after = (await c.query(
        `INSERT INTO stock_levels (tenant_id, store_id, product_id, qty) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, store_id, product_id) DO UPDATE SET qty = stock_levels.qty + EXCLUDED.qty RETURNING qty`,
        [a.tenant_id, store, p.id, change])).rows[0].qty;
      await c.query(
        `INSERT INTO stock_movements (tenant_id, store_id, product_id, change, qty_after, reason, note, member_id, transfer_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [a.tenant_id, store, p.id, change, after, reason, note, a.member_id, transferId, at]);
    };
    const plan = [
      { no: 'TR-0001', lines: items.slice(0, 3).map((p, i) => [p, 4, i === 1 ? 3 : 4]), days: 7, received: true,
        note: 'Restock the branch before the clinic week', receiveNote: 'One pack arrived damaged and was thrown away' },
      { no: 'TR-0002', lines: items.slice(3, 5).map((p) => [p, 3, null]), days: 0, received: false, note: 'Branch is running low' },
    ];
    for (const t of plan) {
      const sentAt = new Date(Date.now() - t.days * 86_400_000 - 3 * 3_600_000);
      const recvAt = new Date(sentAt.getTime() + 5 * 3_600_000);
      const row = (await c.query(
        `INSERT INTO stock_transfers (tenant_id, transfer_no, from_store_id, to_store_id, status, note, receive_note, created_by, created_at,
                                      dispatched_by, dispatched_at, received_by, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $8, $9, $10, $11) RETURNING id`,
        [a.tenant_id, t.no, a.id, b.id, t.received ? 'received' : 'in_transit', t.note, t.receiveNote || '', a.member_id, sentAt,
          t.received ? a.member_id : null, t.received ? recvAt : null])).rows[0];
      for (const [p, sent, got] of t.lines) {
        await c.query(`INSERT INTO stock_transfer_lines (tenant_id, transfer_id, product_id, qty_sent, qty_received, unit_cost_cents)
                       VALUES ($1, $2, $3, $4, $5, $6)`, [a.tenant_id, row.id, p.id, sent, got, p.cost_cents]);
        await move(a.id, p, -sent, 'transfer_out', `${t.no} to ${b.name}`, row.id, sentAt);
        if (got) await move(b.id, p, got, 'transfer_in', `${t.no} from ${a.name}`, row.id, recvAt);
      }
    }
    await c.query('UPDATE tenants SET transfer_seq = 2 WHERE id = $1', [a.tenant_id]);
  });

  // US-705: Kofi's Corner sent a "we miss you" SMS twelve days ago (one number
  // failed, one customer opted out) and has an email draft for its best customers.
  await withAdmin(async (c) => {
    const t = (await c.query(
      `SELECT t.id, m.id AS member_id FROM tenants t JOIN memberships m ON m.tenant_id = t.id AND m.role = 'owner' WHERE t.slug = 'kofis-corner'`)).rows[0];
    if (!t) return;
    const sms = (await c.query(
      `INSERT INTO campaigns (tenant_id, name, channel, body, segment, status, created_by, created_at, sent_by, sent_at, finished_at)
       VALUES ($1, 'We miss you (SMS)', 'sms', 'Hi {{first_name}}, it has been a while! Show this text at {{business}} this week for 10% off. You have {{points}} points.',
               '{"not_visited_for_days": 14}', 'sent', $2, now() - interval '13 days', $2, now() - interval '12 days', now() - interval '12 days')
       RETURNING id`, [t.id, t.member_id])).rows[0];
    const people = (await c.query(
      `SELECT id, phone FROM customers WHERE tenant_id = $1 AND marketing_consent AND anonymised_at IS NULL AND phone <> '' ORDER BY name`, [t.id])).rows;
    for (const [i, p] of people.entries()) {
      const failed = i === 2;
      await c.query(
        `INSERT INTO campaign_messages (tenant_id, campaign_id, customer_id, address, status, error, provider_ref, unsubscribe_token, attempts,
                                        sent_at, delivered_at, unsubscribed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, now() - interval '12 days', $9, $10)`,
        [t.id, sms.id, p.id, p.phone, failed ? 'failed' : 'delivered', failed ? 'Invalid phone number' : '', `SMS-seed${i}`,
          crypto.randomBytes(18).toString('base64url'), failed ? null : new Date(Date.now() - 12 * 86_400_000 + 60_000),
          i === 4 ? new Date(Date.now() - 11 * 86_400_000) : null]);
    }
    await c.query(
      `INSERT INTO campaigns (tenant_id, name, channel, subject, body, segment, created_by)
       VALUES ($1, 'Thank you, regulars', 'email', '{{first_name}}, a thank-you from {{business}}',
               'Hi {{first_name}},\n\nThank you for shopping with us so often. Your next coffee is on us: just show this email.\n\nSee you soon!',
               '{"min_visits": 3, "visited_within_days": 30}', $2)`, [t.id, t.member_id]);
  });

  // US-1003: HealthPlus books its sales in Xero: a week of journals is posted
  // (simulated), and the last two days are waiting to be posted.
  {
    const hp = (await adminPool.query(
      `SELECT t.id, (now() AT TIME ZONE t.timezone)::date::text AS today FROM tenants t WHERE t.slug = 'healthplus'`)).rows[0];
    if (hp) {
      await adminPool.query(
        `INSERT INTO accounting_settings (tenant_id, provider, external_org, connected_at, accounts)
         VALUES ($1, 'xero', 'HealthPlus Pharmacy Ltd (Xero demo)', now() - interval '10 days',
                 '{"revenue": {"code": "200", "name": "Sales"}, "tax": {"code": "820", "name": "VAT payable"}}')`, [hp.id]);
      const stores = (await adminPool.query('SELECT id FROM stores WHERE tenant_id = $1', [hp.id])).rows;
      for (let d = 9; d >= 3; d--) {
        const date = new Date(Date.parse(`${hp.today}T00:00:00Z`) - d * 86_400_000).toISOString().slice(0, 10);
        for (const st of stores) await postDay(hp.id, { storeId: st.id, date });
      }
    }
  }

  // US-1004: Kofi's Corner sells online from its shop's stock. The simulated
  // shop lives in the server's memory, so the first sync after start-up lists
  // the products; one earlier online order is on record.
  await withAdmin(async (c) => {
    const k = (await c.query(
      `SELECT t.id, s.id AS store_id FROM tenants t JOIN stores s ON s.tenant_id = t.id WHERE t.slug = 'kofis-corner' ORDER BY s.created_at LIMIT 1`)).rows[0];
    if (!k) return;
    await c.query(`INSERT INTO ecommerce_connections (tenant_id, platform, shop_domain, store_id, webhook_secret, connected_at)
                   VALUES ($1, 'shopify', 'kofis-corner.myshopify.com', $2, $3, now() - interval '3 days')`,
      [k.id, k.store_id, crypto.randomBytes(24).toString('base64url')]);
    const p = (await c.query(`SELECT name, sku, price_cents FROM products WHERE tenant_id = $1 AND track_stock AND active ORDER BY name LIMIT 1`, [k.id])).rows[0];
    if (p) {
      await c.query(`INSERT INTO ecommerce_orders (tenant_id, external_order_id, order_number, total_cents, lines, received_at)
                     VALUES ($1, 'gid://shopify/Order/1001', '#1001', $2, $3, now() - interval '2 days')`,
        [k.id, p.price_cents * 2, JSON.stringify([{ sku: p.sku, title: p.name, quantity: 2, price_cents: p.price_cents }])]);
      await c.query(`INSERT INTO ecommerce_sync_log (tenant_id, kind, message, created_at) VALUES ($1, 'order', 'Online order #1001: 1 line taken off stock', now() - interval '2 days')`, [k.id]);
    }
  });

  // US-107: HealthPlus staff sign in at pos.healthplus.example (verified, with
  // a certificate); a second domain is still waiting for its DNS record.
  await adminPool.query(
    `INSERT INTO custom_domains (tenant_id, domain, verification_token, status, last_checked_at, verified_at, cert_status, cert_issued_at, cert_expires_at, check_error)
     SELECT id, 'pos.healthplus.example', $1, 'verified', now() - interval '1 hour', now() - interval '20 days', 'issued',
            now() - interval '20 days', now() + interval '70 days', ''
       FROM tenants WHERE slug = 'healthplus'
     UNION ALL
     SELECT id, 'tills.healthplus-lekki.example', $2, 'pending', now() - interval '5 minutes', NULL, 'none', NULL, NULL,
            'No TXT record found at _tillcloud-challenge.tills.healthplus-lekki.example yet. DNS changes can take up to an hour.'
       FROM tenants WHERE slug = 'healthplus'`, [crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex')]);

  // US-1402: HealthPlus head office lets stores move prices up to 15%. Femi
  // (Ikeja only) raised two prices and took sunscreen off Ikeja's menu.
  await adminPool.query("UPDATE tenants SET store_overrides = 'price_and_menu', override_max_pct = 15 WHERE slug = 'healthplus'");
  for (const [sku, factor, available, reason, daysAgo] of [
    ['OTC-PARA', 1.1, true, 'Higher rent and delivery costs in Ikeja', 12],
    ['OTC-ORS', 1.08, true, 'Matching the pharmacy across the road', 6],
    ['PC-SUN', null, false, 'Not selling in Ikeja; stock moved to Lekki', 3]]) {
    await adminPool.query(
      `WITH x AS (
         SELECT t.id AS tenant_id, s.id AS store_id, p.id AS product_id, p.price_cents, m.id AS member_id, u.full_name
           FROM tenants t JOIN stores s ON s.tenant_id = t.id AND s.name = 'Ikeja'
           JOIN products p ON p.tenant_id = t.id AND p.sku = $1
           JOIN users u ON u.email = 'femi@healthplus.test' JOIN memberships m ON m.user_id = u.id AND m.tenant_id = t.id
          WHERE t.slug = 'healthplus'),
       o AS (INSERT INTO store_product_overrides (tenant_id, store_id, product_id, price_cents, available, reason, updated_by, updated_at)
             SELECT tenant_id, store_id, product_id, CASE WHEN $2::numeric IS NULL THEN NULL ELSE round(price_cents * $2::numeric / 100) * 100 END,
                    $3, $4, member_id, now() - make_interval(days => $5) FROM x RETURNING *)
       INSERT INTO store_override_events (tenant_id, store_id, product_id, action, new_price_cents, new_available, central_price_cents,
                                          reason, actor_id, actor_name, created_at)
       SELECT o.tenant_id, o.store_id, o.product_id, 'set', o.price_cents, o.available, x.price_cents, o.reason, x.member_id, x.full_name, o.updated_at
         FROM o JOIN x ON x.product_id = o.product_id`, [sku, factor, available, reason, daysAgo]);
  }

  // US-805: the café owner gets a weekly sales-by-day PDF on Monday mornings.
  await adminPool.query(`INSERT INTO report_schedules (tenant_id, member_id, report, frequency, weekday, hour, format, unsubscribe_token,
                                                       next_run_at, last_sent_at)
    SELECT t.id, m.id, 'sales_by_day', 'weekly', 1, 7, 'pdf', encode(gen_random_bytes(24), 'hex'),
           next_report_run('weekly', 1, NULL, 7, t.timezone, now()), next_report_run('weekly', 1, NULL, 7, t.timezone, now()) - interval '7 days'
      FROM tenants t JOIN memberships m ON m.tenant_id = t.id AND m.role = 'owner' WHERE t.slug = 'ama-cafe' LIMIT 1`);

  // US-1302: a finished support session at the café, with its request log.
  await withAdmin(async (c) => {
    const who = (await c.query(
      `SELECT u.id AS admin_id, m.id AS member_id, m.tenant_id, mu.full_name FROM users u, memberships m JOIN users mu ON mu.id = m.user_id
         JOIN tenants t ON t.id = m.tenant_id WHERE u.email = $1 AND t.slug = 'ama-cafe' AND m.role = 'owner' LIMIT 1`, [PLATFORM_ADMIN.email])).rows[0];
    if (!who) return;
    const imp = (await c.query(
      `INSERT INTO impersonations (admin_user_id, admin_name, tenant_id, member_id, member_name, reason, started_at, expires_at, ended_at, ended_reason)
       VALUES ($1, $2, $3, $4, $5, 'Ticket 1043: kitchen tickets for table 4 show the wrong modifiers',
               now() - interval '3 days 2 hours', now() - interval '3 days 1 hour 30 minutes', now() - interval '3 days 1 hour 48 minutes', 'ended by support')
       RETURNING id, started_at`, [who.admin_id, PLATFORM_ADMIN.name, who.tenant_id, who.member_id, who.full_name])).rows[0];
    const steps = [['GET', '/api/auth/me', 200], ['GET', '/api/tables/floor', 200], ['GET', '/api/tables/kitchen', 200],
      ['GET', '/api/modifiers', 200], ['POST', '/api/billing/subscribe', 403], ['GET', '/api/tables/kitchen', 200], ['POST', '/api/auth/impersonation/end', 204]];
    for (const [i, [method, path, status]] of steps.entries()) {
      await c.query(`INSERT INTO impersonation_actions (impersonation_id, method, path, status, at) VALUES ($1, $2, $3, $4, $5::timestamptz + make_interval(mins => $6))`,
        [imp.id, method, path, status, imp.started_at, i * 2]);
    }
    for (const [action, details, mins] of [['support.impersonation_started', { as: who.full_name, reason: 'Ticket 1043: kitchen tickets for table 4 show the wrong modifiers', minutes: 30 }, 0],
      ['support.impersonation_ended', { reason: 'ended by support', requests: steps.length }, 12]]) {
      await c.query(`INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details, impersonation_id, created_at)
                     VALUES ($1, $2, $3, 'impersonation', $4, $5, $6, $7::timestamptz + make_interval(mins => $8))`,
      [who.tenant_id, `${PLATFORM_ADMIN.name} (TillCloud support)`, action, String(imp.id), details, imp.id, imp.started_at, mins]);
    }
  });

  const today = new Date().toISOString().slice(0, 10);
  await computeMetrics(new Date(Date.now() - 179 * 86_400_000).toISOString().slice(0, 10), today);

  // US-1403: HealthPlus is trialling single sign-on (switched on for them by
  // the platform team) with its Entra ID tenant; the connection is set up but
  // not yet switched on.
  await adminPool.query(`INSERT INTO feature_flag_overrides (flag_key, tenant_id, enabled, note, set_by)
                         SELECT 'sso', id, true, 'Enterprise trial of single sign-on', 'seed' FROM tenants WHERE slug = 'healthplus'`);
  await adminPool.query(
    `INSERT INTO sso_connections (tenant_id, name, issuer, client_id, client_secret_enc, authorization_endpoint, token_endpoint, jwks_uri,
                                  email_domains, role_mappings, default_role, enabled)
     SELECT id, 'HealthPlus Entra ID', 'https://login.microsoftonline.com/healthplus-demo/v2.0', 'tillcloud-pos', $1,
            'https://login.microsoftonline.com/healthplus-demo/oauth2/v2.0/authorize', 'https://login.microsoftonline.com/healthplus-demo/oauth2/v2.0/token',
            'https://login.microsoftonline.com/healthplus-demo/discovery/v2.0/keys', '{healthplus.test}',
            '[{"group":"POS-Managers","role":"manager"},{"group":"POS-Cashiers","role":"cashier"},{"group":"Finance","role":"accountant"}]', NULL, false
       FROM tenants WHERE slug = 'healthplus'`, [encryptSecret('demo-client-secret')]);

  // US-502: Kofi's front till takes cards on a paired Stripe terminal. Today's
  // card sales there were approved by the gateway; one card was declined.
  await adminPool.query(`
    WITH r AS (SELECT r.id, r.store_id, r.tenant_id FROM registers r JOIN tenants t ON t.id = r.tenant_id
                WHERE t.slug = 'kofis-corner' ORDER BY r.created_at LIMIT 1),
         term AS (INSERT INTO card_terminals (tenant_id, register_id, store_id, terminal_ref, label)
                  SELECT tenant_id, id, store_id, 'tmr_' || encode(gen_random_bytes(9), 'hex'), 'Front counter terminal' FROM r RETURNING *),
         pays AS (SELECT p.id, p.amount_cents, p.sale_id, s.sold_at, row_number() OVER (ORDER BY s.sold_at) AS n
                    FROM payments p JOIN sales s ON s.id = p.sale_id JOIN r ON r.id = s.register_id
                   WHERE p.method = 'card' AND s.sold_at > now() - interval '1 day' AND p.capture_status IS DISTINCT FROM 'pending'),
         pi AS (INSERT INTO card_payment_intents (tenant_id, store_id, register_id, terminal_id, gateway_ref, amount_cents, currency, status,
                                                  card_brand, card_last4, payment_method, sale_id, created_at, updated_at)
                SELECT term.tenant_id, term.store_id, term.register_id, term.id, 'pi_' || encode(gen_random_bytes(12), 'hex'), pays.amount_cents,
                       'GHS', 'succeeded', (ARRAY['visa', 'mastercard'])[1 + pays.n % 2], lpad((1000 + pays.n * 37 % 9000)::text, 4, '0'),
                       'pm_' || encode(gen_random_bytes(12), 'hex'), pays.sale_id, pays.sold_at, pays.sold_at
                  FROM pays CROSS JOIN term RETURNING id, sale_id, gateway_ref, card_brand, card_last4)
    UPDATE payments p SET intent_id = pi.id, reference = pi.gateway_ref, card_brand = pi.card_brand, card_last4 = pi.card_last4
      FROM pi WHERE p.sale_id = pi.sale_id AND p.method = 'card'`);
  await adminPool.query(`
    INSERT INTO card_payment_intents (tenant_id, store_id, register_id, terminal_id, gateway_ref, amount_cents, currency, status, failure_reason, created_at, updated_at)
    SELECT t.tenant_id, t.store_id, t.register_id, t.id, 'pi_' || encode(gen_random_bytes(12), 'hex'), 4513, 'GHS', 'failed',
           'The card was declined (insufficient funds)', now() - interval '2 hours', now() - interval '2 hours'
      FROM card_terminals t JOIN tenants x ON x.id = t.tenant_id WHERE x.slug = 'kofis-corner'`);

  // US-1005: Kofi's front till runs the hardware helper with an Epson receipt
  // printer (and its cash drawer) and a Honeywell scanner; the second till has no helper.
  await adminPool.query(`
    UPDATE registers r SET hardware_reported_at = now() - interval '5 minutes', hardware = $1
      FROM (SELECT r.id FROM registers r JOIN tenants t ON t.id = r.tenant_id WHERE t.slug = 'kofis-corner' ORDER BY r.created_at LIMIT 1) f
     WHERE r.id = f.id`, [{ helper_version: '1.0.0', devices: [
    { id: 'usb:lp0', kind: 'printer', name: 'EPSON TM-T20III', model: 'Epson TM-T20, TM-T82, TM-T88 and TM-m30 series', connection: 'USB', supported: true },
    { id: 'hid:1-3', kind: 'scanner', name: 'Honeywell Voyager 1250g', model: 'Zebra (Symbol), Honeywell, Datalogic and any USB or Bluetooth scanner in keyboard (HID) mode', connection: 'USB (keyboard mode)', supported: true },
  ] }]);

  // US-1404: first daily backup of every business, each to its own region's storage.
  await runBackups();

  console.log(`
Demo logins (password for every staff account: ${DEMO_PASSWORD})
  Platform admin ... ${PLATFORM_ADMIN.email} / ${PLATFORM_ADMIN.password}
  kofis-corner ..... kofi@kofis-corner.test (owner)  abena@ (manager)  yaw@ (cashier)
  ama-cafe ......... ama@ama-cafe.test (owner)  kwame@ (manager)  esi@ / nana@ (cashiers)
  healthplus ....... chidi@healthplus.test (owner)  ngozi@ (manager)  tunde@ (cashier)  femi@ (manager, Ikeja only)
  bella-salon ...... bella@bella-salon.test (tenant is SUSPENDED, login is refused)
  Two businesses ... efua@books-and-tax.test (accountant at kofis-corner and ama-cafe)
Till PINs: owner 1111, manager 2222, cashier 3333 (ama-cafe also has 4444)`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  seed({ resetFirst: process.argv.includes('--reset') })
    .then(() => closePools())
    .catch(async (err) => {
      console.error('[seed] failed:', err);
      await closePools().catch(() => {});
      process.exit(1);
    });
}
