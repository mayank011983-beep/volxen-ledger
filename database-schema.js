require('dotenv').config();

const crypto = require('crypto');
const admin = require('firebase-admin');
const { createClient } = require('@supabase/supabase-js');

const DB_PROVIDER = String(process.env.DB_PROVIDER || 'firebase').toLowerCase();
const FIRESTORE_COLLECTION = process.env.FIRESTORE_COLLECTION || 'volxen_invoices';
const SUPABASE_TABLE = process.env.SUPABASE_TABLE || 'volxen_invoices';
const VALID_STATUSES = ['Due', 'Paid'];
const ALLOWED_SORT_FIELDS = ['uniqueId', 'customerName', 'date', 'totalAmount', 'status'];

const SUPABASE_SQL_SCHEMA = `
create table if not exists public.${SUPABASE_TABLE} (
  id uuid primary key default gen_random_uuid(),
  unique_id text not null unique,
  customer_name text not null,
  invoice_date text not null,
  invoice_time text not null,
  total_amount numeric(12, 2) not null,
  status text not null default 'Due',
  pdf_base64 text not null,
  line_items jsonb not null default '[]'::jsonb,
  payment_meta jsonb not null default '{}'::jsonb,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_${SUPABASE_TABLE}_status on public.${SUPABASE_TABLE}(status);
create index if not exists idx_${SUPABASE_TABLE}_customer_name on public.${SUPABASE_TABLE}(customer_name);
`;

let providerName = 'firebase';
let firestore = null;
let supabase = null;

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function initializeFirebase() {
  try {
    if (admin.apps.length > 0) {
      firestore = admin.firestore();
      providerName = 'firebase';
      return;
    }

    const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

    if (serviceAccountJson) {
      admin.initializeApp({
        credential: admin.credential.cert(JSON.parse(serviceAccountJson))
      });
    } else {
      admin.initializeApp({
        credential: admin.credential.applicationDefault()
      });
    }

    firestore = admin.firestore();
    providerName = 'firebase';
  } catch (_error) {
    throw createHttpError(
      500,
      'Failed to initialize Firebase. Provide FIREBASE_SERVICE_ACCOUNT_JSON or valid Google application default credentials.'
    );
  }
}

function initializeSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    throw createHttpError(
      500,
      'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when DB_PROVIDER is set to supabase.'
    );
  }

  try {
    supabase = createClient(url, key, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    });
    providerName = 'supabase';
  } catch (_error) {
    throw createHttpError(500, 'Failed to initialize Supabase client.');
  }
}

if (DB_PROVIDER === 'supabase') {
  initializeSupabase();
} else {
  initializeFirebase();
}

function normalizeBase64Pdf(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw createHttpError(400, 'The final PDF base64 string is required.');
  }

  const trimmed = input.trim();
  if (trimmed.startsWith('data:application/pdf;base64,')) {
    return trimmed;
  }

  return `data:application/pdf;base64,${trimmed}`;
}

function normalizeCurrencyAmount(value) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue) || numericValue < 0) {
    throw createHttpError(400, 'Total Amount must be a valid positive number.');
  }

  return Number(numericValue.toFixed(2));
}

function normalizeLineItems(items) {
  if (!Array.isArray(items)) {
    return [];
  }

  return items
    .map((item) => ({
      label: String(item.label || item.name || item.description || '').trim(),
      quantity: Number(item.quantity || 0),
      unitPrice: Number(item.unitPrice || item.rate || 0),
      total: Number(item.total || item.amount || 0)
    }))
    .filter((item) => item.label);
}

function normalizeUniqueId(uniqueId) {
  const value = String(uniqueId || '').trim();

  if (!value) {
    throw createHttpError(400, 'Unique ID is required.');
  }

  if (!/^[A-Za-z0-9_-]{8,64}$/.test(value)) {
    throw createHttpError(
      400,
      'Unique ID must be 8-64 characters and use only letters, numbers, underscores, or hyphens.'
    );
  }

  return value;
}

function validateInvoicePayload(payload) {
  const customerName = String(payload.customerName || '').trim();
  const date = String(payload.date || '').trim();
  const time = String(payload.time || '').trim();
  const uniqueId = normalizeUniqueId(payload.uniqueId);
  const totalAmount = normalizeCurrencyAmount(payload.totalAmount);
  const pdfBase64 = normalizeBase64Pdf(payload.pdfBase64);
  const lineItems = normalizeLineItems(payload.lineItems);

  if (!customerName) {
    throw createHttpError(400, 'Customer Name is required.');
  }

  if (!date) {
    throw createHttpError(400, 'Date is required.');
  }

  if (!time) {
    throw createHttpError(400, 'Time is required.');
  }

  return {
    customerName,
    date,
    time,
    uniqueId,
    totalAmount,
    pdfBase64,
    lineItems,
    status: 'Due',
    meta: {
      source: String(payload.source || 'invoice_frontend').trim(),
      notes: String(payload.notes || '').trim()
    }
  };
}

function sanitizeInvoice(record) {
  return {
    id: record.id || record.uniqueId,
    uniqueId: record.uniqueId,
    customerName: record.customerName,
    date: record.date,
    time: record.time,
    totalAmount: Number(record.totalAmount || 0),
    status: record.status,
    pdfBase64: record.pdfBase64,
    lineItems: Array.isArray(record.lineItems) ? record.lineItems : [],
    paymentMeta: record.paymentMeta || {},
    meta: record.meta || {},
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  };
}

function toSupabaseRow(invoice) {
  return {
    unique_id: invoice.uniqueId,
    customer_name: invoice.customerName,
    invoice_date: invoice.date,
    invoice_time: invoice.time,
    total_amount: invoice.totalAmount,
    status: invoice.status,
    pdf_base64: invoice.pdfBase64,
    line_items: invoice.lineItems,
    payment_meta: invoice.paymentMeta || {},
    meta: invoice.meta || {},
    created_at: invoice.createdAt,
    updated_at: invoice.updatedAt
  };
}

function fromSupabaseRow(row) {
  if (!row) {
    return null;
  }

  return sanitizeInvoice({
    id: row.id,
    uniqueId: row.unique_id,
    customerName: row.customer_name,
    date: row.invoice_date,
    time: row.invoice_time,
    totalAmount: row.total_amount,
    status: row.status,
    pdfBase64: row.pdf_base64,
    lineItems: row.line_items,
    paymentMeta: row.payment_meta,
    meta: row.meta,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  });
}

function getComparableDate(invoice) {
  const strict = Date.parse(`${invoice.date}T${invoice.time}`);
  if (!Number.isNaN(strict)) {
    return strict;
  }

  const loose = Date.parse(`${invoice.date} ${invoice.time}`);
  if (!Number.isNaN(loose)) {
    return loose;
  }

  const created = Date.parse(invoice.createdAt || '');
  return Number.isNaN(created) ? 0 : created;
}

async function getInvoiceByUniqueId(uniqueId) {
  const normalizedUniqueId = normalizeUniqueId(uniqueId);

  if (providerName === 'supabase') {
    const { data, error } = await supabase
      .from(SUPABASE_TABLE)
      .select('*')
      .eq('unique_id', normalizedUniqueId)
      .maybeSingle();

    if (error) {
      throw createHttpError(500, error.message);
    }

    return fromSupabaseRow(data);
  }

  const snapshot = await firestore.collection(FIRESTORE_COLLECTION).doc(normalizedUniqueId).get();
  if (!snapshot.exists) {
    return null;
  }

  return sanitizeInvoice(snapshot.data());
}

async function createInvoice(payload) {
  const normalizedPayload = validateInvoicePayload(payload);
  const existingInvoice = await getInvoiceByUniqueId(normalizedPayload.uniqueId);

  if (existingInvoice) {
    throw createHttpError(409, `Invoice with Unique ID ${normalizedPayload.uniqueId} already exists.`);
  }

  const timestamp = new Date().toISOString();
  const invoice = sanitizeInvoice({
    ...normalizedPayload,
    id: normalizedPayload.uniqueId,
    paymentMeta: {},
    createdAt: timestamp,
    updatedAt: timestamp
  });

  if (providerName === 'supabase') {
    const { data, error } = await supabase
      .from(SUPABASE_TABLE)
      .insert(toSupabaseRow(invoice))
      .select('*')
      .single();

    if (error) {
      throw createHttpError(500, error.message);
    }

    return fromSupabaseRow(data);
  }

  await firestore.collection(FIRESTORE_COLLECTION).doc(invoice.uniqueId).set(invoice);
  return invoice;
}

function sortInvoices(invoices, sortBy, order) {
  const direction = String(order || 'desc').toLowerCase() === 'asc' ? 1 : -1;

  return [...invoices].sort((left, right) => {
    let leftValue;
    let rightValue;

    if (sortBy === 'totalAmount') {
      leftValue = Number(left.totalAmount || 0);
      rightValue = Number(right.totalAmount || 0);
    } else if (sortBy === 'date') {
      leftValue = getComparableDate(left);
      rightValue = getComparableDate(right);
    } else {
      leftValue = String(left[sortBy] || '').toLowerCase();
      rightValue = String(right[sortBy] || '').toLowerCase();
    }

    if (leftValue < rightValue) {
      return -1 * direction;
    }

    if (leftValue > rightValue) {
      return 1 * direction;
    }

    return 0;
  });
}

async function listInvoices(options = {}) {
  const search = String(options.search || '').trim().toLowerCase();
  const status = String(options.status || '').trim();
  const sortBy = ALLOWED_SORT_FIELDS.includes(options.sortBy) ? options.sortBy : 'date';
  const order = String(options.order || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
  const limit = Number(options.limit || 250);

  let invoices = [];

  if (providerName === 'supabase') {
    const { data, error } = await supabase.from(SUPABASE_TABLE).select('*').limit(limit);

    if (error) {
      throw createHttpError(500, error.message);
    }

    invoices = (data || []).map(fromSupabaseRow);
  } else {
    const snapshot = await firestore.collection(FIRESTORE_COLLECTION).limit(limit).get();
    invoices = snapshot.docs.map((doc) => sanitizeInvoice(doc.data()));
  }

  let filtered = invoices;

  if (status) {
    filtered = filtered.filter((invoice) => invoice.status === status);
  }

  if (search) {
    filtered = filtered.filter((invoice) => {
      const haystack = `${invoice.uniqueId} ${invoice.customerName}`.toLowerCase();
      return haystack.includes(search);
    });
  }

  return sortInvoices(filtered, sortBy, order);
}

async function updateInvoiceStatus(uniqueId, status, meta = {}) {
  const invoice = await getInvoiceByUniqueId(uniqueId);

  if (!invoice) {
    throw createHttpError(404, 'Invoice not found.');
  }

  const nextStatus = String(status || '').trim();

  if (!VALID_STATUSES.includes(nextStatus)) {
    throw createHttpError(400, `Status must be one of: ${VALID_STATUSES.join(', ')}`);
  }

  const updatedInvoice = sanitizeInvoice({
    ...invoice,
    status: nextStatus,
    meta: {
      ...invoice.meta,
      lastMutationSource: meta.source || 'manual_override',
      managerNote: meta.managerNote || invoice.meta.managerNote || '',
      actor: meta.actor || 'manager-dashboard',
      lastStatusChangeAt: new Date().toISOString()
    },
    updatedAt: new Date().toISOString()
  });

  if (providerName === 'supabase') {
    const { data, error } = await supabase
      .from(SUPABASE_TABLE)
      .update({
        status: updatedInvoice.status,
        meta: updatedInvoice.meta,
        updated_at: updatedInvoice.updatedAt
      })
      .eq('unique_id', updatedInvoice.uniqueId)
      .select('*')
      .single();

    if (error) {
      throw createHttpError(500, error.message);
    }

    return fromSupabaseRow(data);
  }

  await firestore.collection(FIRESTORE_COLLECTION).doc(updatedInvoice.uniqueId).set(updatedInvoice, {
    merge: true
  });

  return updatedInvoice;
}

async function handlePaymentConfirmation(payment) {
  const uniqueId = normalizeUniqueId(payment.uniqueId);
  const invoice = await getInvoiceByUniqueId(uniqueId);

  if (!invoice) {
    throw createHttpError(404, `Invoice ${uniqueId} was not found.`);
  }

  const updatedInvoice = sanitizeInvoice({
    ...invoice,
    status: 'Paid',
    paymentMeta: {
      ...invoice.paymentMeta,
      gateway: String(payment.gateway || 'scan_to_settle').trim(),
      paymentId: String(payment.paymentId || '').trim() || crypto.randomUUID(),
      txHash: String(payment.txHash || '').trim(),
      settledAmount: Number(payment.settledAmount || invoice.totalAmount),
      confirmedAt: payment.confirmedAt || new Date().toISOString(),
      lastWebhookPayload: payment.rawPayload || {}
    },
    meta: {
      ...invoice.meta,
      lastMutationSource: 'payment_webhook'
    },
    updatedAt: new Date().toISOString()
  });

  if (providerName === 'supabase') {
    const { data, error } = await supabase
      .from(SUPABASE_TABLE)
      .update({
        status: updatedInvoice.status,
        payment_meta: updatedInvoice.paymentMeta,
        meta: updatedInvoice.meta,
        updated_at: updatedInvoice.updatedAt
      })
      .eq('unique_id', updatedInvoice.uniqueId)
      .select('*')
      .single();

    if (error) {
      throw createHttpError(500, error.message);
    }

    return fromSupabaseRow(data);
  }

  await firestore.collection(FIRESTORE_COLLECTION).doc(updatedInvoice.uniqueId).set(updatedInvoice, {
    merge: true
  });

  return updatedInvoice;
}

async function getDashboardStats() {
  const invoices = await listInvoices({
    limit: 1000,
    sortBy: 'date',
    order: 'desc'
  });

  const totalDueAmount = invoices
    .filter((invoice) => invoice.status === 'Due')
    .reduce((sum, invoice) => sum + Number(invoice.totalAmount || 0), 0);

  const totalPaidAmount = invoices
    .filter((invoice) => invoice.status === 'Paid')
    .reduce((sum, invoice) => sum + Number(invoice.totalAmount || 0), 0);

  const pendingInvoices = invoices.filter((invoice) => invoice.status === 'Due').length;

  return {
    provider: providerName,
    totalInvoices: invoices.length,
    totalDueAmount: Number(totalDueAmount.toFixed(2)),
    totalPaidAmount: Number(totalPaidAmount.toFixed(2)),
    pendingInvoices,
    schema: providerName === 'supabase' ? SUPABASE_SQL_SCHEMA : 'Firestore document schema'
  };
}

module.exports = {
  DB_PROVIDER,
  VALID_STATUSES,
  SUPABASE_SQL_SCHEMA,
  createInvoice,
  listInvoices,
  getInvoiceByUniqueId,
  updateInvoiceStatus,
  handlePaymentConfirmation,
  getDashboardStats
};
