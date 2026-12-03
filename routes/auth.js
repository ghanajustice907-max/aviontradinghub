// routes/auth.js
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const User = require('../models/User');
const { chatDb } = require('../models/db');

/* ---------- Password hashing (Node crypto, no extra deps) ---------- */
// New passwords stored as "salt:hash" (scrypt). Existing plaintext
// users are still accepted at login, then left as-is until they change password.
function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
    if (typeof stored !== 'string' || !stored.includes(':')) {
        // Legacy plaintext password
        return String(password) === String(stored);
    }
    const [salt, hash] = stored.split(':');
    try {
        const test = crypto.scryptSync(String(password), salt, 64);
        return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), test);
    } catch {
        return false;
    }
}

/* ---------- Shared user shape for API responses ---------- */
function publicUser(user) {
    return {
        _id: user._id,
        id: user._id,
        username: user.username || user.fullName || '',
        fullName: user.fullName || user.username || '',
        email: user.email,
        country: user.country || '',
        role: user.role || 'user',
        wallet: user.wallet || { realBalance: 0, demoBalance: 10000 }
    };
}

// ==========================================
// REGISTRATION
// ==========================================

// POST /api/auth/register  — used by the landing page
// Body: { fullName, email, country, password }
router.post('/register', (req, res) => {
    const fullName = (req.body.fullName || '').trim();
    const email = (req.body.email || '').trim().toLowerCase();
    const country = (req.body.country || '').trim();
    const password = req.body.password;

    if (!fullName || !email || !password) {
        return res.status(400).json({ success: false, message: 'Full name, email and password are required.' });
    }
    if (String(password).length < 8) {
        return res.status(400).json({ success: false, message: 'Password must be at least 8 characters long.' });
    }

    User.findOne({ email: email }, (err, existingUser) => {
        if (existingUser) {
            return res.status(409).json({ success: false, message: 'An account with this email already exists.' });
        }

        const newUser = {
            username: fullName,
            fullName: fullName,
            email: email,
            country: country,
            password: hashPassword(password),
            role: 'user',
            kycStatus: 'PENDING',
            wallet: {
                realBalance: 0.00,
                demoBalance: 10000.00
            },
            createdAt: new Date()
        };

        User.insert(newUser, (insertErr, doc) => {
            if (insertErr) {
                return res.status(500).json({ success: false, message: 'Registration failed. Please try again.' });
            }
            res.status(201).json({
                success: true,
                message: 'Account created successfully!',
                user: publicUser(doc)
            });
        });
    });
});

// POST /api/auth/signup — legacy route kept for backwards compatibility
// Body: { username, email, password }
router.post('/signup', (req, res) => {
    const { username, email, password } = req.body;

    if (!username || !email || !password) {
        return res.status(400).json({ success: false, message: 'Please fill in all fields.' });
    }

    User.findOne({ email: email }, (err, existingUser) => {
        if (existingUser) {
            return res.status(400).json({ success: false, message: 'Email is already registered.' });
        }

        const newUser = {
            username: username.trim(),
            fullName: username.trim(),
            email: email.trim().toLowerCase(),
            country: '',
            password: hashPassword(password),
            role: 'user',
            kycStatus: 'PENDING',
            wallet: {
                realBalance: 0.00,
                demoBalance: 10000.00
            },
            createdAt: new Date()
        };

        User.insert(newUser, (insertErr, doc) => {
            if (insertErr) {
                return res.status(500).json({ success: false, error: insertErr.message });
            }
            res.status(201).json({
                success: true,
                message: 'Account created successfully!',
                user: publicUser(doc),
                userId: doc._id
            });
        });
    });
});

// ==========================================
// LOGIN
// ==========================================

// POST /api/auth/login
// Body: { email, password }
router.post('/login', (req, res) => {
    const email = (req.body.email || '').trim().toLowerCase();
    const password = req.body.password;

    if (!email || !password) {
        return res.status(400).json({ success: false, message: 'Please provide email and password.' });
    }

    User.findOne({ email: email }, (err, user) => {
        if (err || !user) {
            return res.status(401).json({ success: false, message: 'Invalid email or password.' });
        }

        if (!verifyPassword(password, user.password)) {
            return res.status(401).json({ success: false, message: 'Invalid email or password.' });
        }

        res.json({
            success: true,
            message: 'Login successful',
            user: publicUser(user)
        });
    });
});

// ==========================================
// USER PROFILE & WALLET
// ==========================================

// GET /api/auth/profile/:id
router.get('/profile/:id', (req, res) => {
    const userId = req.params.id;

    User.findOne({ _id: userId }, (err, user) => {
        if (err || !user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }
        res.json({ success: true, user: publicUser(user) });
    });
});

// POST /api/auth/wallet/update — trading profits/losses
router.post('/wallet/update', (req, res) => {
    const { userId, accountType, profitAmount } = req.body;
    const amount = parseFloat(profitAmount);

    if (!userId || isNaN(amount)) {
        return res.status(400).json({ success: false, message: 'Invalid payload: userId and numeric profitAmount required.' });
    }

    User.findOne({ _id: userId }, (err, user) => {
        if (err || !user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        const currentWallet = user.wallet || { realBalance: 0, demoBalance: 10000 };
        let realBalance = Number(currentWallet.realBalance || 0);
        let demoBalance = Number(currentWallet.demoBalance !== undefined ? currentWallet.demoBalance : 10000);

        if (accountType === 'Real') {
            realBalance = Math.max(0, realBalance + amount);
        } else {
            demoBalance = Math.max(0, demoBalance + amount);
        }

        const updatedWallet = { realBalance, demoBalance };

        User.update({ _id: userId }, { $set: { wallet: updatedWallet } }, {}, (updateErr, numUpdated) => {
            if (updateErr || numUpdated === 0) {
                return res.status(500).json({ success: false, message: 'Failed to update database balance.' });
            }
            res.json({ success: true, wallet: updatedWallet });
        });
    });
});

// ==========================================
// M-PESA STK PUSH CALLBACK / WEBHOOK
// ==========================================
router.post('/mpesa/callback', (req, res) => {
    const body = req.body;

    try {
        const callbackData = (body && body.Body && body.Body.stkCallback) || body;
        const resultCode = callbackData.ResultCode;

        if (resultCode === 0) {
            const metadata = (callbackData && callbackData.CallbackMetadata && callbackData.CallbackMetadata.Item) || [];
            let amountPaid = 0;
            let mpesaReceiptNumber = '';

            metadata.forEach(item => {
                if (item.Name === 'Amount') amountPaid = parseFloat(item.Value);
                if (item.Name === 'MpesaReceiptNumber') mpesaReceiptNumber = item.Value;
            });

            const userId = callbackData.CheckoutRequestID || req.query.userId || body.userId;

            if (!userId || isNaN(amountPaid) || amountPaid <= 0) {
                return res.status(400).json({ success: false, message: 'Invalid callback metadata: missing userId or amount.' });
            }

            User.findOne({ _id: userId }, (err, user) => {
                if (err || !user) {
                    return res.status(404).json({ success: false, message: 'User not found for deposit.' });
                }

                const currentWallet = user.wallet || { realBalance: 0, demoBalance: 10000 };
                const updatedWallet = {
                    realBalance: Number(currentWallet.realBalance || 0) + amountPaid,
                    demoBalance: Number(currentWallet.demoBalance !== undefined ? currentWallet.demoBalance : 10000)
                };

                User.update({ _id: userId }, { $set: { wallet: updatedWallet } }, {}, (updateErr, numUpdated) => {
                    if (updateErr || numUpdated === 0) {
                        return res.status(500).json({ success: false, message: 'Failed to update wallet balance in database.' });
                    }
                    console.log(`✅ STK Push Success: Credited $${amountPaid} to user ${userId} (Receipt: ${mpesaReceiptNumber})`);
                    res.json({ success: true, message: 'Real balance updated successfully.' });
                });
            });
        } else {
            console.log('❌ STK Push Failed or Cancelled:', callbackData.ResultDesc || 'Transaction cancelled');
            res.json({ success: true, message: 'Callback received (Transaction failed/cancelled).' });
        }
    } catch (err) {
        console.error('M-Pesa callback processing error:', err);
        res.status(500).json({ success: false, message: 'Server error processing callback.' });
    }
});

// ==========================================
// USER SUPPORT CHAT ROUTES
// ==========================================

// GET /api/auth/chat/:userId
router.get('/chat/:userId', (req, res) => {
    const { userId } = req.params;
    chatDb.find({ userId: userId }).sort({ timestamp: 1 }).exec((err, messages) => {
        if (err) return res.status(500).json({ success: false, error: err.message });
        res.json({ success: true, messages });
    });
});

// POST /api/auth/chat/send
router.post('/chat/send', (req, res) => {
    const { userId, sender, message } = req.body;

    if (!userId || !message) {
        return res.status(400).json({ success: false, message: 'Missing userId or message.' });
    }

    const chatMessage = {
        userId: String(userId),
        sender: sender || 'user',
        message: String(message).trim(),
        timestamp: new Date()
    };

    chatDb.insert(chatMessage, (err, doc) => {
        if (err) {
            console.error('❌ NeDB Chat Insert Error:', err);
            return res.status(500).json({ success: false, error: err.message });
        }
        res.json({ success: true, message: doc });
    });
});

module.exports = router;