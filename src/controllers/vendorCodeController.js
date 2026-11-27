/**
 * Vendor Codes — Finance, admin and director only.
 *
 * After Finance approves a vendor's KYC, an authorised user types in a Vendor
 * Code for it by hand, to tell apart vendors that share a name. Codes are never
 * generated. Each code belongs to exactly one vendor across the whole CRM:
 *
 *   - compared case-insensitively, ignoring leading/trailing spaces (and runs
 *     of spaces inside), so "VEN-001", " ven-001 " and "Ven-001" are one code;
 *   - enforced by a unique database index over every code a vendor has ever
 *     held (Vendor.vendorCodeKeys), so two users saving the same code
 *     at the same moment cannot both succeed, and a code that was replaced is
 *     never handed to another vendor.
 *
 * Only Finance, admin and director may use these endpoints
 * (canManageVendorCode); everyone else — Purchase, Operations and every other
 * department — gets 403. The code itself is `select: false` on the model, so no
 * other response carries it either.
 */
const Vendor = require('../models/Vendor');
const { canManageVendorCode } = require('../utils/department');

const MAX_CODE_LENGTH = 30;
const MAX_REASON_LENGTH = 300;
// Letters and digits, with spaces and - _ / . between them (VEN-001, V/2026/07)
const CODE_RX = /^[A-Za-z0-9][A-Za-z0-9 ._/-]*$/;
const NOT_ALLOWED = 'Vendor Codes can be viewed and managed only by the Finance Department, Admin and Director.';

/**
 * Tidy a code as typed, and derive the key it is compared by.
 * @returns {{ display?: string, key?: string, problem?: string }}
 */
const parseVendorCode = (raw) => {
    const display = String(raw ?? '').trim().replace(/\s+/g, ' ');
    if (!display) return { problem: 'Enter a Vendor Code.' };
    if (display.length > MAX_CODE_LENGTH) return { problem: `A Vendor Code can be at most ${MAX_CODE_LENGTH} characters.` };
    if (!CODE_RX.test(display)) {
        return { problem: 'Use letters, numbers, spaces and - _ / . only, starting with a letter or number.' };
    }
    return { display, key: display.toUpperCase() };
};

const denyUnlessAllowed = (req, res) => {
    if (canManageVendorCode(req.user)) return false;
    res.status(403).json({ success: false, message: NOT_ALLOWED });
    return true;
};

/**
 * Who already holds this code, as a message for Finance — or null when it is
 * free (or held by `exceptVendorId` itself).
 */
const takenBy = async (key, display, exceptVendorId) => {
    const holder = await Vendor.findOne({ vendorCodeKeys: key })
        .select({ vendorName: 1, companyName: 1, isActive: 1, vendorCode: 1 })
        .lean();
    if (!holder || String(holder._id) === String(exceptVendorId || '')) return null;
    const name = holder.vendorName || holder.companyName || 'another vendor';
    const deleted = holder.isActive === false ? ' (a deleted vendor)' : '';
    const current = holder.vendorCode && parseVendorCode(holder.vendorCode).key === key;
    return current
        ? `Vendor Code "${display}" is already assigned to ${name}${deleted}. Each Vendor Code can belong to one vendor only.`
        : `Vendor Code "${display}" was used for ${name}${deleted} before and cannot be given to another vendor.`;
};

const by = (req) => ({ byUser: req.user._id || req.user.id, byName: req.user.name });

const failed = (res, error, label) => {
    if (error.name === 'CastError') return res.status(404).json({ success: false, message: 'Vendor not found' });
    console.error(`${label} error:`, error);
    return res.status(500).json({ success: false, message: 'Server error', error: error.message });
};

// @desc    Is this Vendor Code free? (checked as the user types)
// @route   GET /api/vendors/vendor-codes/check?code=...&vendor=<id>
// @access  Private (Finance, admin, director)
exports.checkVendorCode = async (req, res) => {
    try {
        if (denyUnlessAllowed(req, res)) return;
        const parsed = parseVendorCode(req.query.code);
        if (parsed.problem) {
            return res.status(200).json({ success: true, data: { valid: false, available: false, message: parsed.problem } });
        }
        const taken = await takenBy(parsed.key, parsed.display, req.query.vendor);
        return res.status(200).json({
            success: true,
            data: { valid: true, available: !taken, code: parsed.display, message: taken || `"${parsed.display}" is available.` },
        });
    } catch (error) {
        return failed(res, error, 'Check vendor code');
    }
};

// @desc    Assign a Vendor Code to an approved vendor that has none
// @route   POST /api/vendors/:id/vendor-code   { code }
// @access  Private (Finance, admin, director)
exports.assignVendorCode = async (req, res) => {
    try {
        if (denyUnlessAllowed(req, res)) return;
        const parsed = parseVendorCode(req.body?.code);
        if (parsed.problem) return res.status(400).json({ success: false, message: parsed.problem });

        const vendor = await Vendor.findById(req.params.id).select({ vendorName: 1, kycStatus: 1, isActive: 1, vendorCode: 1 });
        if (!vendor || vendor.isActive === false) return res.status(404).json({ success: false, message: 'Vendor not found' });
        if (vendor.vendorCode) {
            return res.status(409).json({
                success: false, status: 'has_code',
                message: `${vendor.vendorName} already has Vendor Code "${vendor.vendorCode}". Use Change Vendor Code to replace it.`,
            });
        }
        if (vendor.kycStatus !== 'approved') {
            return res.status(400).json({
                success: false, status: 'not_approved',
                message: "A Vendor Code can be assigned only after Finance approves the vendor's KYC.",
            });
        }
        const taken = await takenBy(parsed.key, parsed.display, vendor._id);
        if (taken) return res.status(409).json({ success: false, status: 'taken', message: taken });

        // The uniqueness guarantee is the index: make sure it exists before writing
        await Vendor.init();
        const now = new Date();
        let result;
        try {
            // One atomic, conditional write: still approved, still without a
            // code, and the code is not held by any other vendor (unique index)
            result = await Vendor.updateOne(
                { _id: vendor._id, isActive: { $ne: false }, kycStatus: 'approved', vendorCode: { $exists: false } },
                {
                    $set: {
                        vendorCode: parsed.display,
                        vendorCodeAssignedAt: now,
                        vendorCodeAssignedBy: by(req).byUser,
                        vendorCodeAssignedByName: by(req).byName,
                    },
                    $addToSet: { vendorCodeKeys: parsed.key },
                    $push: { vendorCodeHistory: { action: 'assigned', code: parsed.display, ...by(req), at: now } },
                }
            );
        } catch (err) {
            if (err.code !== 11000) throw err;
            const message = (await takenBy(parsed.key, parsed.display, vendor._id))
                || `Vendor Code "${parsed.display}" was just assigned to another vendor.`;
            return res.status(409).json({ success: false, status: 'taken', message });
        }
        if (!result.matchedCount) {
            // Something changed between the checks and the write
            const now2 = await Vendor.findById(vendor._id).select({ kycStatus: 1, vendorCode: 1 }).lean();
            return res.status(409).json(now2?.vendorCode
                ? { success: false, status: 'has_code', message: `This vendor was just given Vendor Code "${now2.vendorCode}".` }
                : { success: false, status: 'not_approved', message: "This vendor's KYC is no longer approved, so a Vendor Code cannot be assigned." });
        }

        return res.status(200).json({
            success: true,
            message: `Vendor Code "${parsed.display}" assigned to ${vendor.vendorName}.`,
            data: { _id: vendor._id, vendorCode: parsed.display, vendorCodeAssignedAt: now, vendorCodeAssignedByName: by(req).byName },
        });
    } catch (error) {
        return failed(res, error, 'Assign vendor code');
    }
};

// @desc    Replace a vendor's Vendor Code (e.g. a mistake when it was entered).
//          The old code stays reserved for this vendor and is never given to
//          another one.
// @route   PUT /api/vendors/:id/vendor-code   { code, reason }
// @access  Private (Finance, admin, director)
exports.changeVendorCode = async (req, res) => {
    try {
        if (denyUnlessAllowed(req, res)) return;
        const parsed = parseVendorCode(req.body?.code);
        if (parsed.problem) return res.status(400).json({ success: false, message: parsed.problem });
        const reason = String(req.body?.reason ?? '').trim();
        if (reason.length < 3) {
            return res.status(400).json({ success: false, message: 'Give a reason for changing the Vendor Code. It is kept in the code\'s history.' });
        }
        if (reason.length > MAX_REASON_LENGTH) {
            return res.status(400).json({ success: false, message: `Keep the reason under ${MAX_REASON_LENGTH} characters.` });
        }

        const vendor = await Vendor.findById(req.params.id).select({ vendorName: 1, isActive: 1, vendorCode: 1 });
        if (!vendor || vendor.isActive === false) return res.status(404).json({ success: false, message: 'Vendor not found' });
        if (!vendor.vendorCode) {
            return res.status(409).json({ success: false, status: 'no_code', message: 'This vendor has no Vendor Code yet. Use Add Vendor Code.' });
        }
        if (parsed.display === vendor.vendorCode) {
            return res.status(400).json({ success: false, message: `"${parsed.display}" is already this vendor's Vendor Code.` });
        }
        const taken = await takenBy(parsed.key, parsed.display, vendor._id);
        if (taken) return res.status(409).json({ success: false, status: 'taken', message: taken });

        await Vendor.init();
        const now = new Date();
        const previous = vendor.vendorCode;
        let result;
        try {
            result = await Vendor.updateOne(
                // Only if nobody changed it meanwhile
                { _id: vendor._id, isActive: { $ne: false }, vendorCode: previous },
                {
                    $set: {
                        vendorCode: parsed.display,
                        vendorCodeAssignedAt: now,
                        vendorCodeAssignedBy: by(req).byUser,
                        vendorCodeAssignedByName: by(req).byName,
                    },
                    $addToSet: { vendorCodeKeys: parsed.key },
                    $push: { vendorCodeHistory: { action: 'changed', code: parsed.display, previousCode: previous, reason, ...by(req), at: now } },
                }
            );
        } catch (err) {
            if (err.code !== 11000) throw err;
            const message = (await takenBy(parsed.key, parsed.display, vendor._id))
                || `Vendor Code "${parsed.display}" was just assigned to another vendor.`;
            return res.status(409).json({ success: false, status: 'taken', message });
        }
        if (!result.matchedCount) {
            return res.status(409).json({
                success: false, status: 'conflict',
                message: 'This Vendor Code was changed by someone else just now. Reload the page and try again.',
            });
        }

        return res.status(200).json({
            success: true,
            message: `Vendor Code for ${vendor.vendorName} changed from "${previous}" to "${parsed.display}".`,
            data: { _id: vendor._id, vendorCode: parsed.display, previousCode: previous, vendorCodeAssignedAt: now, vendorCodeAssignedByName: by(req).byName },
        });
    } catch (error) {
        return failed(res, error, 'Change vendor code');
    }
};

exports.parseVendorCode = parseVendorCode;
