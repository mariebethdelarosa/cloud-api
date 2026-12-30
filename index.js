require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const { Pool } = require('pg');

const ca = process.env.CA_CERT || (fs.existsSync('./ca.pem') ? fs.readFileSync('./ca.pem', 'utf8') : undefined);
const url = new URL(process.env.DATABASE_URL);
url.searchParams.delete('sslmode');
const pool = new Pool({
  connectionString: url.toString(),
  ssl: process.env.DB_SSL === 'false' ? false : { ca, rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' },
});

const app = express();
app.use(cors());
app.use(express.json());

const fail = (status, message) => Object.assign(new Error(message), { status });
const isCount = (n) => Number.isInteger(n) && n > 0;
const route = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(e.message);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'Server error' });
});
async function tx(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}
const SELECT = `SELECT p.id,p.name,p.price,p.description,p.category,p.is_active,COALESCE(i.quantity,0) AS quantity
  FROM products p LEFT JOIN inventory i ON i.product_id=p.id`;

app.get('/api/products', route(async (req, res) => res.json((await pool.query(`${SELECT} WHERE p.is_active ORDER BY p.id`)).rows)));
// includes inactive products so soft deletes reach the POS
app.get('/api/sync-inventory', route(async (req, res) => res.json((await pool.query(`${SELECT} ORDER BY p.id`)).rows)));

app.post('/api/store-checkout', route(async (req, res) => {
  const { cart } = req.body;
  if (!Array.isArray(cart) || !cart.length || !cart.every((i) => isCount(i.id) && isCount(i.cartQuantity))) throw fail(400, 'Invalid cart');
  const total = await tx(async (db) => {
    let sum = 0;
    const lines = [];
    for (const item of [...cart].sort((a, b) => a.id - b.id)) {
      // conditional update locks the row, so two buyers cannot take the last item
      const r = await db.query(`UPDATE inventory i SET quantity=i.quantity-$1 FROM products p
        WHERE i.product_id=$2 AND p.id=$2 AND p.is_active AND i.quantity>=$1 RETURNING p.price`, [item.cartQuantity, item.id]);
      if (!r.rowCount) throw fail(409, 'Not enough stock or product removed');
      sum += Number(r.rows[0].price) * item.cartQuantity;
      lines.push([item.id, item.cartQuantity, r.rows[0].price]);
    }
    const o = await db.query("INSERT INTO orders (total_amount,order_type) VALUES ($1,'online') RETURNING id", [sum.toFixed(2)]);
    for (const l of lines) await db.query('INSERT INTO order_items (order_id,product_id,quantity,price_at_time) VALUES ($1,$2,$3,$4)', [o.rows[0].id, ...l]);
    return sum;
  });
  res.json({ success: true, total });
}));

app.post('/api/sync-sales', route(async (req, res) => {
  const { local_order_id, total_amount, items } = req.body;
  if (!local_order_id || !Array.isArray(items) || !items.length || !items.every((i) => isCount(i.product_id) && isCount(i.quantity))) throw fail(400, 'Invalid sale');
  const added = await tx(async (db) => {
    const o = await db.query(`INSERT INTO orders (total_amount,order_type,sync_id) VALUES ($1,'pos',$2)
      ON CONFLICT (sync_id) DO NOTHING RETURNING id`, [total_amount, local_order_id]);
    if (!o.rowCount) return false;
    for (const i of items) {
      await db.query('INSERT INTO order_items (order_id,product_id,quantity,price_at_time) VALUES ($1,$2,$3,$4)', [o.rows[0].id, i.product_id, i.quantity, i.price_at_time]);
      // the store sale already happened, so always record it; negative stock flags a conflict
      const r = await db.query('UPDATE inventory SET quantity=quantity-$1 WHERE product_id=$2 RETURNING quantity', [i.quantity, i.product_id]);
      if (r.rows[0]?.quantity < 0) console.warn(`Stock conflict: product ${i.product_id} is ${r.rows[0].quantity}`);
    }
    return true;
  });
  res.json({ success: true, message: added ? 'Synced' : 'Already synced' });
}));

app.post('/api/restock', route(async (req, res) => {
  const { product_id, amount } = req.body;
  if (!isCount(product_id) || !isCount(amount)) throw fail(400, 'Enter a whole number above 0');
  const r = await pool.query('UPDATE inventory SET quantity=quantity+$1 WHERE product_id=$2', [amount, product_id]);
  if (!r.rowCount) throw fail(404, 'Product not found');
  res.json({ success: true });
}));

app.delete('/api/products/:id', route(async (req, res) => {
  const id = Number(req.params.id);
  if (!isCount(id)) throw fail(400, 'Invalid id');
  const r = await pool.query('UPDATE products SET is_active=FALSE WHERE id=$1', [id]);
  if (!r.rowCount) throw fail(404, 'Product not found');
  res.json({ success: true });
}));

app.listen(process.env.PORT || 3001, () => console.log('Cloud API running'));
