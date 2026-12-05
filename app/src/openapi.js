// US-1001: the published OpenAPI description of /api/v1, served at
// /api/v1/openapi.json and rendered at /api-docs.html.
import { config } from './config.js';

const id = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
const q = (name, description, schema = { type: 'string' }, required = false) => ({ name, in: 'query', required, description, schema });
const dateQ = (name, description) => q(name, description, { type: 'string', format: 'date' });
const ok = (description, schema = { type: 'object' }) => ({ 200: { description, content: { 'application/json': { schema } } } });
const created = (description) => ({ 201: { description, content: { 'application/json': { schema: { type: 'object' } } } } });
const body = (properties, required = []) => ({ required: true, content: { 'application/json': { schema: { type: 'object', properties, required } } } });
const list = (ref) => ({ type: 'array', items: { $ref: `#/components/schemas/${ref}` } });
const op = (summary, permission, extra) => ({ summary, description: `Needs the **${permission}** permission.`, 'x-permission': permission, ...extra });

export function openapi() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'TillCloud POS API',
      version: '1.0.0',
      description: 'Read and update your own business\'s catalog, stock, customers, sales and reports.\n\n'
        + 'Authenticate with an API key created by an owner in Settings → API keys: `Authorization: Bearer tc_live_…`. '
        + 'A key only sees its own business and can only do what its permissions allow.\n\n'
        + 'Each key has a per-minute rate limit. Every response carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and '
        + '`X-RateLimit-Reset` (Unix time); over the limit you get `429` with `Retry-After` in seconds.\n\n'
        + 'Send an `Idempotency-Key` header (a UUID) with every `POST`, `PUT`, `PATCH` and `DELETE`, and the same key when you retry: '
        + 'the first result is replayed (with `Idempotent-Replayed: true`) instead of the write being done twice. Keys last 24 hours; '
        + 'reusing one for a different request gives `422`, and retrying while the first attempt is still running gives `409` with `Retry-After`.\n\n'
        + 'Money is in minor units (cents) as integers. Errors are JSON: `{ "error": "message" }`.\n\n'
        + 'To be told about sales, refunds and stock changes as they happen instead of polling, add a webhook in Settings → Webhooks. '
        + 'Each POST carries `X-TillCloud-Signature: t=<unix time>,v1=<hex>`, where v1 is HMAC-SHA256 of `<t>.<raw body>` with the endpoint\'s signing secret.',
    },
    servers: [{ url: `${config.appUrl}/api/v1` }],
    security: [{ apiKey: [] }],
    paths: {
      '/stores': { get: op('List stores and registers', 'any', { responses: ok('Stores', list('Store')) }) },
      '/products': {
        get: op('List products', 'any', {
          parameters: [q('store_id', 'Include stock_qty for this store', { type: 'string', format: 'uuid' }), q('q', 'Search name, SKU or barcode'),
            q('all', 'Set to 1 to include inactive products')],
          responses: ok('Products', list('Product')),
        }),
        post: op('Create a product', 'products.manage', {
          requestBody: body({ name: { type: 'string' }, variant_name: { type: 'string' }, sku: { type: 'string' }, barcode: { type: 'string' },
            price: { type: 'string', example: '12.50' }, cost: { type: 'string' }, category_id: { type: 'string', format: 'uuid' },
            tax_rate_id: { type: 'string', format: 'uuid' }, opening_stock: { type: 'integer' } }, ['name', 'sku', 'price']),
          responses: created('The product'),
        }),
      },
      '/products/{id}': {
        put: op('Update a product', 'products.manage', { parameters: [id], requestBody: body({ name: { type: 'string' }, sku: { type: 'string' }, price: { type: 'string' } }, ['name', 'sku', 'price']), responses: ok('The product') }),
      },
      '/inventory': {
        get: op('Stock levels in a store', 'inventory.manage', {
          parameters: [q('store_id', 'Store', { type: 'string', format: 'uuid' }, true), q('q', 'Search'), q('low', 'Set to 1 for items at or below their reorder point')],
          responses: ok('Rows and totals'),
        }),
      },
      '/inventory/adjustments': {
        post: op('Adjust stock', 'inventory.manage', {
          requestBody: body({ store_id: { type: 'string', format: 'uuid' }, product_id: { type: 'string', format: 'uuid' },
            mode: { type: 'string', enum: ['change', 'count'] }, qty: { type: 'integer' },
            reason: { type: 'string', enum: ['received', 'count', 'damaged', 'lost', 'returned', 'other'] }, note: { type: 'string' } },
          ['store_id', 'product_id', 'qty']),
          responses: created('Quantity before and after'),
        }),
      },
      '/inventory/movements': {
        get: op('Stock movement history for a product', 'inventory.manage', {
          parameters: [q('product_id', 'Product', { type: 'string', format: 'uuid' }, true), q('store_id', 'Store', { type: 'string', format: 'uuid' })],
          responses: ok('Movements'),
        }),
      },
      '/customers': {
        get: op('Find customers', 'customers.manage', { parameters: [q('q', 'Name, phone or email')], responses: ok('Customers', list('Customer')) }),
        post: op('Create a customer', 'customers.manage', {
          requestBody: body({ name: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' }, notes: { type: 'string' },
            marketing_consent: { type: 'boolean', description: 'Only true if the customer agreed' },
            force: { type: 'boolean', description: 'Create even if the phone or email matches someone (otherwise 409 with duplicates)' } }, ['name']),
          responses: { ...created('The customer'), 409: { description: 'A likely duplicate exists; body has `duplicates`' } },
        }),
      },
      '/customers/{id}': {
        get: op('A customer with history, points and consent', 'customers.manage', { parameters: [id], responses: ok('Customer profile') }),
        put: op('Update a customer', 'customers.manage', { parameters: [id], requestBody: body({ name: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' } }, ['name']), responses: ok('The customer') }),
      },
      '/customers/{id}/consent': {
        post: op('Record marketing consent or its withdrawal', 'customers.manage', {
          parameters: [id], requestBody: body({ consented: { type: 'boolean' }, source: { type: 'string', enum: ['back_office', 'customer_request'] } }, ['consented']),
          responses: ok('Consent state'),
        }),
      },
      '/sales': {
        get: op('List sales and refunds', 'sales.view', {
          parameters: [dateQ('from', 'First day (business time zone)'), dateQ('to', 'Last day'), q('kind', 'sale or refund'), q('q', 'Receipt number')],
          responses: ok('Up to 500 sales, newest first', list('SaleSummary')),
        }),
      },
      '/sales/{id}': { get: op('A sale with lines and payments', 'sales.view', { parameters: [id], responses: ok('Sale') }) },
      '/reports/sales': {
        get: op('Sales report', 'reports.view', {
          parameters: [dateQ('from', 'First day'), dateQ('to', 'Last day'), q('store_id', 'Store', { type: 'string', format: 'uuid' }),
            q('group', 'product, category, cashier, store, day or payment'), q('format', 'csv for CSV')],
          responses: ok('Report rows'),
        }),
      },
      '/reports/tax': { get: op('Tax report', 'reports.view', { parameters: [dateQ('from', 'First day'), dateQ('to', 'Last day')], responses: ok('Rows by tax rate') }) },
      '/reports/settlements': { get: op('Daily gateway settlements', 'reports.view', { parameters: [dateQ('from', 'First day'), dateQ('to', 'Last day')], responses: ok('Rows by day and gateway') }) },
    },
    components: {
      securitySchemes: { apiKey: { type: 'http', scheme: 'bearer', description: 'An API key: tc_live_…' } },
      schemas: {
        Store: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' }, address: { type: 'string' },
          registers: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } } } } },
        Product: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' }, variant_name: { type: 'string' },
          sku: { type: 'string' }, barcode: { type: 'string' }, price_cents: { type: 'integer' }, cost_cents: { type: 'integer' },
          stock_qty: { type: ['integer', 'null'] }, active: { type: 'boolean' } } },
        Customer: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' }, phone: { type: 'string' },
          email: { type: 'string' }, points_balance: { type: 'integer' }, marketing_consent: { type: 'boolean' } } },
        SaleSummary: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, kind: { type: 'string' }, receipt_no: { type: 'string' },
          total_cents: { type: 'integer' }, sold_at: { type: 'string', format: 'date-time' }, store_name: { type: 'string' } } },
      },
    },
  };
}
