const express = require('express');
const path = require('path');
const fs = require('fs');
const sqlite3 = require('sqlite3').verbose();

const app = express();
const PORT = process.env.PORT || 3000;

// Use the exact folder you requested
const DATABASE_DIR = 'C:\\Volxen Build Ledger Database';
const DATABASE_FILE = path.join(DATABASE_DIR, 'volxen_build_ledger.db');
const PUBLIC_DIR = path.join(__dirname, 'public');

// Ensure the database directory exists
if (!fs.existsSync(DATABASE_DIR)) {
  fs.mkdirSync(DATABASE_DIR, { recursive: true });
}

// Middleware
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Serve static files from /public
app.use(express.static(PUBLIC_DIR));

// SQLite connection
const db = new sqlite3.Database(DATABASE_FILE, (err) => {
  if (err) {
    console.error('Failed to open database:', err.message);
  } else {
    console.log('Connected to SQLite database:', DATABASE_FILE);
  }
});

// Promise helpers
function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}

function dbAll(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows);
    });
  });
}

function dbGet(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row);
    });
  });
}

// Helper to always send valid JSON
function sendJson(res, statusCode, payload) {
  return res.status(statusCode).json(payload);
}

function normalizeBase64(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Accept both raw base64 and data URLs
  const commaIndex = trimmed.indexOf(',');
  if (trimmed.startsWith('data:') && commaIndex !== -1) {
    return trimmed.slice(commaIndex + 1);
  }
  return trimmed;
}

function toInvoiceRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    customerName: row.customerName,
    date: row.date,
    amount: Number(row.amount),
    status: row.status,
    pdfBase64: row.pdfBase64 || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function initDatabase() {
  await dbRun(`
    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      customer_name TEXT NOT NULL,
      invoice_date TEXT NOT NULL,
      amount REAL NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('DUE', 'PAID')),
      pdf_base64 TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await dbRun(`
    CREATE INDEX IF NOT EXISTS idx_invoices_status
    ON invoices(status)
  `);

  await dbRun(`
    CREATE INDEX IF NOT EXISTS idx_invoices_date
    ON invoices(invoice_date)
  `);
}

// Root route serves dashboard
app.get('/', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// API: get all invoices
app.get('/api/invoices', async (req, res) => {
  try {
    const rows = await dbAll(`
      SELECT
        id,
        customer_name AS customerName,
        invoice_date AS date,
        amount,
        status,
        pdf_base64 AS pdfBase64,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM invoices
      ORDER BY datetime(created_at) DESC, datetime(updated_at) DESC
    `);

    return sendJson(res, 200, {
      success: true,
      invoices: rows.map(toInvoiceRow),
    });
  } catch (error) {
    console.error('GET /api/invoices error:', error);
    return sendJson(res, 500, {
      success: false,
      message: 'Failed to fetch invoices.',
    });
  }
});

// API: create new invoice
app.post('/api/invoices', async (req, res) => {
  try {
    const body = req.body || {};

    const id = String(body.id || '').trim();
    const customerName = String(body.customerName || body.name || '').trim();
    const date = String(body.date || '').trim();
    const amount = Number(body.amount);
    const status = String(body.status || '').trim().toUpperCase();
    const pdfBase64 = normalizeBase64(body.pdfBase64 || body.pdf_base64);

    if (!id || !customerName || !date || Number.isNaN(amount) || !Number.isFinite(amount)) {
      return sendJson(res, 400, {
        success: false,
        message: 'Missing or invalid required fields: id, customerName, date, amount.',
      });
    }

    if (!['DUE', 'PAID'].includes(status)) {
      return sendJson(res, 400, {
        success: false,
        message: 'Status must be DUE or PAID.',
      });
    }

    const existing = await dbGet('SELECT id FROM invoices WHERE id = ?', [id]);
    if (existing) {
      return sendJson(res, 409, {
        success: false,
        message: 'Invoice ID already exists.',
      });
    }

    await dbRun(
      `
      INSERT INTO invoices (
        id,
        customer_name,
        invoice_date,
        amount,
        status,
        pdf_base64,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `,
      [id, customerName, date, amount, status, pdfBase64]
    );

    const created = await dbGet(
      `
      SELECT
        id,
        customer_name AS customerName,
        invoice_date AS date,
        amount,
        status,
        pdf_base64 AS pdfBase64,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM invoices
      WHERE id = ?
      `,
      [id]
    );

    return sendJson(res, 201, {
      success: true,
      invoice: toInvoiceRow(created),
    });
  } catch (error) {
    console.error('POST /api/invoices error:', error);
    return sendJson(res, 500, {
      success: false,
      message: 'Failed to create invoice.',
    });
  }
});

// API: update invoice status only
app.put('/api/invoices/:id', async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    const status = String((req.body || {}).status || '').trim().toUpperCase();

    if (!id) {
      return sendJson(res, 400, {
        success: false,
        message: 'Invoice ID is required.',
      });
    }

    if (!['DUE', 'PAID'].includes(status)) {
      return sendJson(res, 400, {
        success: false,
        message: 'Status must be DUE or PAID.',
      });
    }

    const existing = await dbGet('SELECT id FROM invoices WHERE id = ?', [id]);
    if (!existing) {
      return sendJson(res, 404, {
        success: false,
        message: 'Invoice not found.',
      });
    }

    await dbRun(
      `
      UPDATE invoices
      SET status = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
      `,
      [status, id]
    );

    return sendJson(res, 200, {
      success: true,
      message: 'Invoice status updated.',
    });
  } catch (error) {
    console.error('PUT /api/invoices/:id error:', error);
    return sendJson(res, 500, {
      success: false,
      message: 'Failed to update invoice status.',
    });
  }
});

// Optional health check
app.get('/api/health', (req, res) => {
  return sendJson(res, 200, { success: true });
});

initDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Volxen Build Ledger running on http://localhost:${PORT}`);
    });
  })
  .catch((error) => {
    console.error('Database initialization failed:', error);
    process.exit(1);
  });