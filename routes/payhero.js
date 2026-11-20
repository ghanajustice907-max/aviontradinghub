const express = require("express");
const axios = require("axios");
const path = require("path");
const Datastore = require("nedb-promises");

const router = express.Router();

const DARAJA_ENV = process.env.DARAJA_ENV || "sandbox";
const DARAJA_BASE_URL =
    DARAJA_ENV === "production" ?
    "https://api.safaricom.co.ke" :
    "https://sandbox.safaricom.co.ke";

const {
    DARAJA_CONSUMER_KEY,
    DARAJA_CONSUMER_SECRET,
    DARAJA_SHORTCODE,
    DARAJA_TILL_NUMBER,
    DARAJA_PASSKEY,
    DARAJA_CALLBACK_URL,
    DARAJA_TRANSACTION_TYPE
} = process.env;

// Sandbox accepts only the test shortcode/passkey. Production uses your real ones.
const SHORTCODE = DARAJA_SHORTCODE || "174379";
const TILL_NUMBER = DARAJA_TILL_NUMBER || SHORTCODE;
const TRANSACTION_TYPE = DARAJA_TRANSACTION_TYPE || "CustomerBuyGoodsOnline";

const USD_TO_KES = 129.00;

if (!DARAJA_CONSUMER_KEY ||
    !DARAJA_CONSUMER_SECRET ||
    !SHORTCODE ||
    !DARAJA_PASSKEY
) {
    console.warn(
        "⚠️ Daraja credentials missing. Set DARAJA_CONSUMER_KEY, DARAJA_CONSUMER_SECRET, DARAJA_SHORTCODE, and DARAJA_PASSKEY in .env"
    );
}

// ---- Persistent NeDB stores ----
const transactionsDB = Datastore.create({
    filename: path.join(__dirname, "..", "database", "transactions.db"),
    autoload: true
});
const usersDB = Datastore.create({
    filename: path.join(__dirname, "..", "database", "users.db"),
    autoload: true
});

// Cache OAuth token until near expiry
let cachedToken = null;
let tokenExpiresAt = 0;

// Basic phone sanity check: 2547XXXXXXXX or 2541XXXXXXXX
function isValidKenyanPhone(phone) {
    return typeof phone === "string" && /^254(7|1)\d{8}$/.test(phone);
}

// Format timestamp as YYYYMMDDHHmmss in East Africa Time (UTC+3)
function getDarajaTimestamp() {
    const now = new Date();
    const eatOffsetMs = 3 * 60 * 60 * 1000;
    const eatDate = new Date(now.getTime() + eatOffsetMs);
    const pad = (n) => String(n).padStart(2, "0");

    return (
        eatDate.getUTCFullYear().toString() +
        pad(eatDate.getUTCMonth() + 1) +
        pad(eatDate.getUTCDate()) +
        pad(eatDate.getUTCHours()) +
        pad(eatDate.getUTCMinutes()) +
        pad(eatDate.getUTCSeconds())
    );
}

function generatePassword(shortCode, passkey, timestamp) {
    return Buffer.from(`${shortCode}${passkey}${timestamp}`).toString("base64");
}

async function getAccessToken() {
    const now = Date.now();
    if (cachedToken && now < tokenExpiresAt) {
        return cachedToken;
    }

    const auth = Buffer.from(
        `${DARAJA_CONSUMER_KEY}:${DARAJA_CONSUMER_SECRET}`
    ).toString("base64");

    const response = await axios.get(
        `${DARAJA_BASE_URL}/oauth/v1/generate?grant_type=client_credentials`, {
            headers: {
                Authorization: `Basic ${auth}`
            },
            timeout: 15000
        }
    );

    const token = response.data.access_token;
    const expiresInSec = Number(response.data.expires_in) || 3599;

    cachedToken = token;
    tokenExpiresAt = now + Math.max(expiresInSec - 60, 30) * 1000;

    return token;
}

function extractCallbackItems(callbackMetadata) {
    const items =
        callbackMetadata && Array.isArray(callbackMetadata.Item) ?
        callbackMetadata.Item : [];
    const parsed = {};
    for (const item of items) {
        if (item && item.Name) {
            parsed[item.Name] = item.Value;
        }
    }
    return parsed;
}

// Credit the user's live wallet in NeDB
async function creditUserWallet(userId, usdAmount) {
    try {
        const user = await usersDB.findOne({ _id: userId });
        if (!user) {
            console.warn(`Wallet credit skipped: user ${userId} not found`);
            return false;
        }

        const wallet = user.wallet || { realBalance: 0, demoBalance: 10000 };
        const currentReal = Number(wallet.realBalance) || 0;
        const newReal = currentReal + Number(usdAmount);

        await usersDB.update({ _id: userId }, {
            $set: {
                "wallet.realBalance": newReal,
                "wallet.demoBalance": Number(wallet.demoBalance) || 10000
            }
        });

        console.log(`Wallet credited: user=${userId} +$${usdAmount.toFixed(2)} -> $${newReal.toFixed(2)}`);
        return true;
    } catch (err) {
        console.error("Wallet credit error:", err.message);
        return false;
    }
}

router.post("/stk-push", async(req, res) => {
    try {
        const { phone_number, amount, account_reference, user_id, transaction_desc } = req.body;

        if (!phone_number || !amount) {
            return res.status(400).json({
                success: false,
                message: "Phone number and amount are required"
            });
        }

        const phone = String(phone_number).replace(/\D/g, "");
        if (!isValidKenyanPhone(phone)) {
            return res.status(400).json({
                success: false,
                message: "Invalid phone number. Use format 2547XXXXXXXX or 2541XXXXXXXX."
            });
        }

        const numericAmount = Number(amount);
        if (!Number.isInteger(numericAmount) || numericAmount < 1) {
            return res.status(400).json({
                success: false,
                message: "Amount must be a positive whole number (KES)."
            });
        }

        const userId = user_id || account_reference || null;

        const callbackUrl =
            DARAJA_CALLBACK_URL ||
            "https://yourdomain.com/api/payhero/callback";

        const externalReference = `TXN-${Date.now()}-${Math.random()
            .toString(36)
            .slice(2, 8)
            .toUpperCase()}`;

        const timestamp = getDarajaTimestamp();
        const password = generatePassword(SHORTCODE, DARAJA_PASSKEY, timestamp);
        const accessToken = await getAccessToken();

        // Sandbox: PartyB must be the sandbox shortcode 174379.
        // Production BuyGoods: PartyB is the till number.
        const receiverShortCode =
            (DARAJA_ENV === "production" && TRANSACTION_TYPE === "CustomerBuyGoodsOnline") ?
            TILL_NUMBER :
            SHORTCODE;

        const payload = {
            BusinessShortCode: SHORTCODE,
            Password: password,
            Timestamp: timestamp,
            TransactionType: TRANSACTION_TYPE,
            Amount: numericAmount,
            PartyA: phone,
            PartyB: receiverShortCode,
            PhoneNumber: phone,
            CallBackURL: callbackUrl,
            AccountReference: "TradeXora",
            TransactionDesc: "Deposit"
        };

        const response = await axios.post(
            `${DARAJA_BASE_URL}/mpesa/stkpush/v1/processrequest`,
            payload, {
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    "Content-Type": "application/json"
                },
                timeout: 30000
            }
        );

        const checkoutRequestId = response.data.CheckoutRequestID || null;
        const merchantRequestId = response.data.MerchantRequestID || null;

        const txnRecord = {
            external_reference: externalReference,
            phone,
            user_id: userId,
            amount_kes: numericAmount,
            amount_usd: Number((numericAmount / USD_TO_KES).toFixed(2)),
            business_shortcode: SHORTCODE,
            receiving_till: receiverShortCode,
            status: "PENDING",
            merchant_request_id: merchantRequestId,
            checkout_request_id: checkoutRequestId,
            mpesa_receipt_number: null,
            result_desc: response.data.ResponseDescription || null,
            createdAt: new Date().toISOString()
        };

        // Persist so callbacks survive server restarts
        const savedTxn = await transactionsDB.insert(txnRecord);

        console.log(
            `STK push queued | ref=${externalReference} | shortcode=${SHORTCODE} -> till=${receiverShortCode} | phone=${phone} | amount=${numericAmount}`
        );

        return res.json({
            success: true,
            message: response.data.CustomerMessage ||
                "STK Push sent successfully. Check your phone and enter your M-Pesa PIN.",
            data: {
                external_reference: externalReference,
                merchant_request_id: merchantRequestId,
                checkout_request_id: checkoutRequestId,
                business_shortcode: SHORTCODE,
                receiving_till: receiverShortCode,
                status: "PENDING"
            }
        });
    } catch (error) {
        // Log the FULL Daraja response so 400s are diagnosable
        console.error("STK ERROR FULL:", {
            status: error.response ? error.response.status : null,
            data: error.response ? error.response.data : null,
            message: error.message
        });

        const status = error.response ? error.response.status : 500;
        const errorData = (error.response && error.response.data) || {};
        const errorMessage =
            errorData.errorMessage ||
            errorData.ResultDesc ||
            errorData.message ||
            "Payment initiation failed";

        return res.status(status >= 400 && status < 500 ? status : 500).json({
            success: false,
            message: errorMessage
        });
    }
});

// Frontend polls this using external_reference or CheckoutRequestID
router.get("/status/:reference", async(req, res) => {
    const lookupKey = req.params.reference;

    const txn = await transactionsDB.findOne({
        $or: [
            { external_reference: lookupKey },
            { checkout_request_id: lookupKey }
        ]
    });

    if (!txn) {
        return res.status(404).json({
            success: false,
            message: "Transaction not found"
        });
    }

    return res.json({
        success: true,
        data: {
            external_reference: txn.external_reference,
            status: txn.status,
            amount_kes: txn.amount_kes,
            amount_usd: txn.amount_usd,
            mpesa_receipt_number: txn.mpesa_receipt_number,
            result_desc: txn.result_desc
        }
    });
});

// Handle both /payhero-callback (legacy path) and /callback (Daraja path)
async function handleDarajaCallback(req, res) {
    console.log("Daraja Callback:", JSON.stringify(req.body));

    try {
        const stkCallback =
            req.body && req.body.Body && req.body.Body.stkCallback ?
            req.body.Body.stkCallback :
            null;

        if (!stkCallback) {
            return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
        }

        const checkoutRequestId = stkCallback.CheckoutRequestID;
        const resultCode = Number(stkCallback.ResultCode);
        const resultDesc = stkCallback.ResultDesc;
        const status = resultCode === 0 ? "SUCCESS" : "FAILED";

        const txn = await transactionsDB.findOne({ checkout_request_id: checkoutRequestId });

        const metadata = extractCallbackItems(stkCallback.CallbackMetadata);

        if (txn) {
            // Idempotency: don't double-credit if callback arrives twice
            if (txn.status !== "PENDING") {
                console.log(`Callback for already-processed txn ${txn.external_reference}, ignoring.`);
                return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
            }

            await transactionsDB.update({ _id: txn._id }, {
                $set: {
                    status,
                    result_code: resultCode,
                    result_desc: resultDesc,
                    mpesa_receipt_number: metadata.MpesaReceiptNumber || null,
                    completedAt: new Date().toISOString()
                }
            });

            console.log(
                `Transaction ${txn.external_reference} (${checkoutRequestId}) marked ${status} | receipt=${metadata.MpesaReceiptNumber || "N/A"}`
            );

            if (status === "SUCCESS" && txn.user_id && txn.amount_usd > 0) {
                await creditUserWallet(txn.user_id, txn.amount_usd);
            }
        } else {
            console.warn(
                `Callback received for unknown CheckoutRequestID: ${checkoutRequestId}`
            );
        }

        return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    } catch (err) {
        console.error("Callback processing error:", err.message);
        return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    }
}

router.post("/payhero-callback", handleDarajaCallback);
router.post("/callback", handleDarajaCallback);

module.exports = router;