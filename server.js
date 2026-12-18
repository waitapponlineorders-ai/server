/**
 * NardoPay Zambia integration tester
 * Country: Zambia (ZM)
 *
 * IMPORTANT:
 * - NardoPay's documented API creates hosted checkout links/sessions.
 * - The API schema does not accept a country or payment-method selector.
 * - The selected country is stored in metadata for your own records only.
 * - The NardoPay API key must remain in the server environment.
 */

require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.NARDOPAY_API_KEY;
const API_BASE = "https://mczqwqsvumfsneoknlep.supabase.co/functions/v1";
const LOG_DIR = path.join(__dirname, "logs");
const MAX_BODY = "1mb";

fs.mkdirSync(LOG_DIR, { recursive: true });

function writeLog(file, record) {
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    ...record
  }) + "\n";

  fs.appendFile(path.join(LOG_DIR, file), line, (err) => {
    if (err) console.error("LOG_WRITE_FAILED", err.message);
  });
}

app.disable("x-powered-by");
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(cors({ origin: "*", methods: ["GET", "POST", "OPTIONS"], allowedHeaders: ["Content-Type", "Authorization"] }));
app.use(express.json({
  limit: MAX_BODY,
  verify: (req, res, buf) => { req.rawBody = buf; }
}));

app.use(rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false
}));

const COUNTRY_CONFIG = {
  ZM: {
    name: "Zambia",
    currencyOptions: ["ZMW"],
    publishedMethods: ["Visa", "Mastercard", "Airtel Money", "MTN MoMo"],
    payoutMethods: ["Airtel Money"],
    note: "NardoPay's Zambia information lists Visa, Mastercard, Airtel Money and MTN MoMo for customer checkout. The documented API does not let this server force a specific payment method; the customer selects an available method on the hosted checkout."
  }
};

// Temporary in-memory mapping for this test deployment.
// A production system should persist this in a database.
const sessionRecords = new Map();

function apiError(status, error, message, details) {
  const body = { success: false, error, message };
  if (details !== undefined) body.details = details;
  return { status, body };
}

function isEmail(value) {
  return typeof value === "string" &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function cleanString(value, max = 200) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function validatePaymentInput(body) {
  const errors = [];
  const country = cleanString(body.country, 2).toUpperCase();
  const config = COUNTRY_CONFIG[country];

  if (!config) errors.push("This tester supports Zambia only (country ZM).");

  const productName = cleanString(body.productName, 120);
  if (!productName) errors.push("productName is required.");

  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) errors.push("amount must be a number greater than 0.");

  const currency = cleanString(body.currency, 3).toUpperCase();
  if (config && !config.currencyOptions.includes(currency)) {
    errors.push(`currency for ${config.name} must be one of: ${config.currencyOptions.join(", ")}.`);
  }

  const customerName = cleanString(body.customerName, 120);
  if (!customerName) errors.push("customerName is required.");

  const customerEmail = cleanString(body.customerEmail, 254).toLowerCase();
  if (!isEmail(customerEmail)) errors.push("customerEmail must be a valid email address.");

  let customerPhone = cleanString(body.customerPhone, 30).replace(/[\s()-]/g, "");
  if (/^0[79]\d{8}$/.test(customerPhone)) customerPhone = "+260" + customerPhone.slice(1);
  else if (/^[79]\d{8}$/.test(customerPhone)) customerPhone = "+260" + customerPhone;
  if (!/^\+260[79]\d{8}$/.test(customerPhone)) {
    errors.push("customerPhone must be a valid Zambian mobile number, e.g. +260971234567 or 0971234567.");
  }

  const description = cleanString(body.description, 500);
  const webhookUrl = cleanString(body.webhookUrl, 500);
  const successUrl = cleanString(body.successUrl, 500);
  const cancelUrl = cleanString(body.cancelUrl, 500);

  if (webhookUrl && (!isHttpUrl(webhookUrl) || !webhookUrl.startsWith("https://"))) {
    errors.push("webhookUrl must be a valid HTTPS URL.");
  }
  if (successUrl && !isHttpUrl(successUrl)) errors.push("successUrl must be a valid HTTP/HTTPS URL.");
  if (cancelUrl && !isHttpUrl(cancelUrl)) errors.push("cancelUrl must be a valid HTTP/HTTPS URL.");

  return {
    errors,
    value: {
      country, config, productName, amount, currency, customerName,
      customerEmail, customerPhone, description, webhookUrl, successUrl, cancelUrl
    }
  };
}

async function nardoRequest(endpoint, method, payload) {
  if (!API_KEY) {
    const err = new Error("NARDOPAY_API_KEY is missing. Add it to the server environment variables.");
    err.status = 500;
    err.provider = { error: "SERVER_CONFIGURATION_ERROR", message: err.message };
    throw err;
  }

  const response = await fetch(`${API_BASE}${endpoint}`, {
    method,
    headers: {
      "Authorization": `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      "Accept": "application/json"
    },
    ...(payload ? { body: JSON.stringify(payload) } : {})
  });

  const rawText = await response.text();
  let data;
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = { raw: rawText };
  }

  if (!response.ok) {
    const err = new Error(
      data.message || data.error || `NardoPay returned HTTP ${response.status}`
    );
    err.status = response.status;
    err.provider = data;
    throw err;
  }

  return { status: response.status, data };
}

function sendUpstreamError(res, err, context) {
  const status = Number(err.status) || 502;
  const provider = err.provider || { message: err.message };
  writeLog("errors.log", {
    level: "error",
    context,
    httpStatus: status,
    message: err.message,
    providerResponse: provider
  });

  return res.status(status).json({
    success: false,
    error: provider.error || "NARDOPAY_REQUEST_FAILED",
    message: provider.message || err.message || "NardoPay request failed.",
    provider: provider,
    context
  });
}

app.get("/health", (req, res) => {
  res.json({
    success: true,
    service: "NardoPay Zambia tester",
    apiKeyConfigured: Boolean(API_KEY),
    countries: Object.keys(COUNTRY_CONFIG),
    timestamp: new Date().toISOString()
  });
});

app.get("/api/countries", (req, res) => {
  res.json({ success: true, countries: COUNTRY_CONFIG });
});

/**
 * Create a NardoPay payment link, then create a single-customer checkout session.
 * NardoPay's API calls are sequential because the session needs the returned link_code.
 */
app.post("/api/payments", async (req, res) => {
  const { errors, value } = validatePaymentInput(req.body || {});
  if (errors.length) {
    const result = apiError(400, "LOCAL_VALIDATION_ERROR", "Please correct the highlighted fields.", errors);
    writeLog("errors.log", { level: "warn", context: "validate-payment", errors });
    return res.status(result.status).json(result.body);
  }

  const v = value;
  const reference = cleanString(req.body.reference, 120) || `TEST-${Date.now()}`;

  // The API documents currency as a fallback; the account currency takes precedence.
  const linkPayload = {
    link_type: "payment",
    product_name: v.productName,
    amount: v.amount,
    currency: v.currency,
    description: v.description || `${v.config.name} payment test`,
    metadata: {
      country: v.country,
      country_name: v.config.name,
      client_reference: reference,
      tester: "nardopay-zambia-tester"
    },
    ...(v.webhookUrl ? { webhook_url: v.webhookUrl } : {}),
    ...(v.successUrl ? { redirect_url: v.successUrl } : {})
  };

  try {
    const linkResult = await nardoRequest("/create-payment-link-api", "POST", linkPayload);
    const link = linkResult.data;

    if (!link.link_code) {
      const err = new Error("NardoPay link response did not include link_code; checkout session cannot be created.");
      err.status = 502;
      err.provider = link;
      throw err;
    }

    const sessionPayload = {
      link_code: link.link_code,
      customer: {
        email: v.customerEmail,
        name: v.customerName,
        phone: v.customerPhone
      },
      client_reference_id: reference,
      metadata: {
        country: v.country,
        country_name: v.config.name,
        currency_requested: v.currency,
        product_name: v.productName,
        amount_requested: v.amount
      },
      ...(v.successUrl ? { success_url: v.successUrl } : {}),
      ...(v.cancelUrl ? { cancel_url: v.cancelUrl } : {}),
      expires_in_minutes: 1440
    };

    const sessionResult = await nardoRequest("/create-checkout-session", "POST", sessionPayload);
    const session = sessionResult.data;

    sessionRecords.set(session.id, {
      country: v.country,
      countryName: v.config.name,
      currencyRequested: v.currency,
      amountRequested: v.amount,
      productName: v.productName,
      customerName: v.customerName,
      customerEmail: v.customerEmail,
      customerPhone: v.customerPhone,
      reference,
      linkId: link.link_id,
      linkCode: link.link_code,
      createdAt: new Date().toISOString()
    });

    writeLog("payments.log", {
      level: "info",
      event: "checkout_session_created",
      sessionId: session.id,
      linkId: link.link_id,
      country: v.country,
      reference,
      amount: v.amount,
      currencyRequested: v.currency
    });

    return res.status(201).json({
      success: true,
      country: v.country,
      countryName: v.config.name,
      publishedCheckoutMethods: v.config.publishedMethods,
      countryNote: v.config.note,
      warning: "Zambia is recorded in metadata. NardoPay's documented API does not accept a country or payment-method selector. The NardoPay account currency takes precedence over the currency fallback; ensure the account is configured for ZMW.",
      link: {
        id: link.link_id,
        code: link.link_code,
        url: link.url,
        currencyReturned: link.currency
      },
      session,
      customer: {
        name: v.customerName,
        email: v.customerEmail,
        phone: v.customerPhone
      },
      receiptStatus: "NOT_PAID_UNCONFIRMED"
    });
  } catch (err) {
    return sendUpstreamError(res, err, "create-payment-and-checkout-session");
  }
});

/** Retrieve authoritative checkout-session status from NardoPay. */
app.get("/api/sessions/:id", async (req, res) => {
  const id = cleanString(req.params.id, 200);
  if (!id) return res.status(400).json({ success: false, error: "INVALID_SESSION_ID", message: "A session ID is required." });

  try {
    const result = await nardoRequest(`/create-checkout-session?id=${encodeURIComponent(id)}`, "GET");
    const record = sessionRecords.get(id) || null;
    const data = result.data || {};
    const status = String(data.status || data.payment_status || "unknown").toLowerCase();
    const transactionId = data.transaction_id || data.transactionId || null;
    // The OpenAPI description says transaction_id is present once paid.
    const paid = ["paid", "completed", "succeeded", "success"].includes(status) || Boolean(transactionId);

    if (paid) {
      writeLog("receipts.log", {
        level: "info",
        event: "provider_session_confirmed_paid",
        sessionId: id,
        transactionId: data.transaction_id || data.transactionId || null,
        reference: record?.reference || data.client_reference_id || null,
        providerStatus: status
      });
    }

    res.json({
      success: true,
      session: data,
      paymentConfirmed: paid,
      receipt: paid ? {
        receiptNumber: data.transaction_id || data.transactionId || id,
        sessionId: id,
        transactionId: data.transaction_id || data.transactionId || null,
        status,
        country: record?.countryName || null,
        amount: record?.amountRequested || null,
        currencyRequested: record?.currencyRequested || null,
        productName: record?.productName || null,
        customerName: record?.customerName || null,
        customerEmail: record?.customerEmail || null,
        reference: record?.reference || data.client_reference_id || null,
        confirmedAt: new Date().toISOString(),
        note: "This is a local confirmation record based on the live NardoPay session response, not a separately issued NardoPay tax invoice."
      } : null
    });
  } catch (err) {
    return sendUpstreamError(res, err, "retrieve-checkout-session-status");
  }
});

/**
 * Webhook receiver: records the exact incoming JSON for diagnostics.
 * NardoPay's public OpenAPI file does not specify a webhook signature scheme or event schema.
 * Do not treat an unverified webhook alone as proof of payment; query the session status endpoint.
 */
app.post("/api/nardopay/webhook", (req, res) => {
  const event = req.body || {};
  writeLog("webhooks.log", {
    level: "info",
    event: "webhook_received_unverified",
    headers: {
      "content-type": req.get("content-type"),
      "user-agent": req.get("user-agent")
    },
    payload: event
  });

  res.status(200).json({
    success: true,
    received: true,
    verified: false,
    message: "Webhook received and logged. This endpoint does not verify a signature because the public NardoPay API specification does not document a webhook signature scheme. Confirm payment by retrieving the checkout session."
  });
});

app.use((err, req, res, next) => {
  writeLog("errors.log", {
    level: "error",
    context: "express-unhandled-error",
    message: err.message,
    stack: err.stack
  });
  res.status(err.status || 500).json({
    success: false,
    error: "SERVER_ERROR",
    message: err.message || "Unexpected server error."
  });
});

app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: "ROUTE_NOT_FOUND",
    message: `No route matches ${req.method} ${req.path}`
  });
});

app.listen(PORT, () => {
  console.log(`NardoPay tester listening on port ${PORT}`);
  console.log(`NardoPay API key configured: ${Boolean(API_KEY)}`);
});
