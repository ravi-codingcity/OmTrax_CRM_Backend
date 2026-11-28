const Vendor = require('../models/Vendor');
const Notification = require('../models/Notification');
const mongoose = require('mongoose');
const User = require('../models/User');
const { validationResult } = require('express-validator');
const {
    canViewVendors, canEditVendors, canGenerateKycLink, canReviewKyc,
    canGenerateCorrectionLink,
    isFinanceUser, isPurchaseUser, isAdminLevel, isOperationsUser,
    PURCHASE_ROLES, FINANCE_ROLES, OPERATIONS_ROLES,
    isValidKycType, DEFAULT_KYC_TYPE, kycTypesForUser, canAccessKycType,
    kycScopeForRequest, kycTypeQuery, canManageVendorCode,
    seesOnlyOwnKyc, ownKycFilter, ownsKycRecord, canManageAlice, ALICE_MAX_LENGTH,
} = require('../utils/department');

const { withSignedDocuments } = require('../services/kycService');

// Vendor Codes are for Finance, admin and director only, and `select: false`
// on the model, so a query returns them only when asked. These ask on behalf of
// such a user, and otherwise leave the query alone — no other role's response
// carries a code.
const VENDOR_CODE_FIELDS = '+vendorCode +vendorCodeAssignedAt +vendorCodeAssignedByName';
// The Accounts Team's "Alice" reference, loaded only for them
const ALICE_FIELDS = '+alice +aliceUpdatedAt +aliceUpdatedByName';
const withVendorCode = (query, user, fields = VENDOR_CODE_FIELDS) => {
    const q = canManageVendorCode(user) ? query.select(fields) : query;
    return canManageAlice(user) ? q.select(ALICE_FIELDS) : q;
};
const safeFor = (user) => ({ vendorCode: canManageVendorCode(user), alice: canManageAlice(user) });
const { TOKEN_TTL_DAYS, correctionFieldsFor, MAX_CORRECTION_TEXT } = require('../constants/kycConstants');

// Generating a full KYC link while a correction is open replaces the
// correction: the vendor fills in the whole form again, so the round ends.
const supersedeOpenCorrection = (vendor) => {
    const open = vendor.openCorrection();
    if (open) open.status = 'superseded';
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The public form lives on the frontend, which reads the token from the path.
const publicKycUrl = (token) => {
    const base = (process.env.PUBLIC_APP_URL || 'https://omtraxcrm.in').replace(/\/+$/, '');
    return `${base}/kyc/${token}`;
};

// Fire-and-forget notification — never let a notification failure break the request.
const notify = async (payload) => {
    try {
        await Notification.create(payload);
    } catch (err) {
        console.error('Vendor notification failed:', err.message);
    }
};

// Notify every active user of the given roles.
const notifyRoles = async (roles, payload) => {
    try {
        const users = await User.find({ role: { $in: roles }, isActive: true }).select('_id role');
        await Promise.all(users.map((u) => notify({ ...payload, forUser: u._id, forRole: u.role })));
    } catch (err) {
        console.error('Vendor role notification failed:', err.message);
    }
};

const denyUnlessCanView = (req, res) => {
    if (canViewVendors(req.user)) return false;
    res.status(403).json({ success: false, message: 'You do not have access to the vendor register' });
    return true;
};

const denyUnlessCanEdit = (req, res) => {
    if (canEditVendors(req.user)) return false;
    res.status(403).json({
        success: false,
        message: 'You are not allowed to create or edit vendor records. Finance reviews vendor details rather than editing them.',
    });
    return true;
};

/**
 * Which KYC form this request is for. An explicit `kycType` wins; otherwise an
 * Operations user gets the Operations form and everyone else Purchase — so
 * existing callers that send nothing keep the Purchase behaviour they had.
 */
const requestedKycType = (req) => {
    const asked = String(req.body?.kycType || req.query?.kycType || '').trim();
    if (isValidKycType(asked)) return asked;
    if (isOperationsUser(req.user)) return 'operations';
    return DEFAULT_KYC_TYPE;
};

/**
 * Stop a caller reaching a vendor whose KYC belongs to the other workflow.
 * Finance and administrators pass for both. A record with no kycType predates
 * Operations and counts as Purchase.
 */
const denyUnlessCanAccessKyc = (req, res, vendor) => {
    if (!canAccessKycType(req.user, vendor?.kycType || DEFAULT_KYC_TYPE)) {
        res.status(403).json({
            success: false,
            message: 'This vendor belongs to a KYC workflow your department does not manage.',
        });
        return true;
    }
    // An Operations Executive opens only the KYC records they raised
    if (!ownsKycRecord(req.user, vendor)) {
        res.status(403).json({
            success: false,
            message: 'You can only open KYC records for links you generated.',
        });
        return true;
    }
    return false;
};

// Ownership only — for actions whose workflow check is done separately (or not
// at all) for everyone else, so their behaviour is unchanged for other roles
const denyUnlessOwnsKyc = (req, res, vendor) => {
    if (ownsKycRecord(req.user, vendor)) return false;
    res.status(403).json({ success: false, message: 'You can only open KYC records for links you generated.' });
    return true;
};

// Fields ownsKycRecord needs, for queries that select a subset
const OWNER_FIELDS = 'kycSourceUser kycHistory.action kycHistory.byUser';

// Limit a vendor query filter to the caller's own KYC records, when they are
// restricted to those. Added with $and so it never collides with a search $or.
const scopeToOwnKyc = (filter, user) => {
    const own = ownKycFilter(user);
    if (own) filter.$and = [...(filter.$and || []), own];
    return filter;
};

const denyUnlessCanGenerateLink = (req, res, kycType = DEFAULT_KYC_TYPE) => {
    if (canGenerateKycLink(req.user, kycType)) return false;
    res.status(403).json({
        success: false,
        message: `You are not allowed to generate ${kycType === 'operations' ? 'Operations' : 'Purchase'} KYC links`,
    });
    return true;
};

// Fields the internal team may set directly on a vendor record.
// `category` and `paymentTerms` were removed from the Add Vendor form; the
// schema still holds them so existing records keep their data, but they are no
// longer writable from the UI.
const EDITABLE = [
    'vendorName', 'companyName', 'contactPerson', 'email', 'phone',
    'address', 'city', 'state', 'pincode', 'gstNumber', 'panNumber',
    'bankName', 'accountHolderName', 'accountNumber', 'ifscCode',
];

// @desc    Create a vendor
// @route   POST /api/vendors
// @access  Private (admin, purchase_manager, finance)
exports.createVendor = async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ success: false, errors: errors.array() });
        }
        if (denyUnlessCanEdit(req, res)) return;

        const data = {};
        EDITABLE.forEach((f) => {
            if (req.body[f] !== undefined) data[f] = req.body[f];
        });

        // Which department this vendor originated from
        data.department = isFinanceUser(req.user) ? 'finance' : 'purchase';
        data.createdBy = req.user.id;
        data.createdByName = req.user.name;
        // Adding a vendor NEVER generates a KYC link. The two are independent
        // actions: a link is minted only by generateKycLink / createKycRequest.
        data.kycStatus = 'not_sent';

        const vendor = new Vendor(data);
        vendor.logKyc('created', req.user, { toStatus: 'not_sent' });
        await vendor.save();

        res.status(201).json({
            success: true,
            message: 'Vendor created successfully',
            data: vendor.toSafeJSON(),
        });
    } catch (error) {
        console.error('Create vendor error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Start a KYC request without filling in the Add Vendor form.
//
//          This is the second, independent way into the vendor register: rather
//          than typing the vendor's details yourself, you create the request
//          with just enough to identify them, send the link, and the vendor
//          fills everything in. Adding a vendor manually never does this.
//
// @route   POST /api/vendors/kyc-request
// @access  Private (admin, director, purchase_manager, finance)
exports.createKycRequest = async (req, res) => {
    try {
        const kycType = requestedKycType(req);
        if (denyUnlessCanGenerateLink(req, res, kycType)) return;

        // The team names the vendor before the link is generated, so the request
        // can be identified in the Vendors list until the vendor submits. That
        // name is temporary: the vendor supplies every detail — their own Legal
        // Name included — through the form, and it replaces this one.
        const vendorName = String(req.body.vendorName || '').trim().replace(/\s+/g, ' ');
        const email = String(req.body.email || '').trim().toLowerCase();
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ success: false, message: 'Enter a valid email address' });
        }

        // Regenerating for an existing vendor is still supported
        let vendor = null;
        if (req.body.vendorId) {
            vendor = await Vendor.findById(req.body.vendorId);
            if (!vendor || !vendor.isActive) {
                return res.status(404).json({ success: false, message: 'Vendor not found' });
            }
            if (denyUnlessOwnsKyc(req, res, vendor)) return;
        } else {
            if (!vendorName) {
                return res.status(400).json({
                    success: false,
                    message: 'Enter the vendor name before generating the KYC link',
                });
            }
            if (vendorName.length > 150) {
                return res.status(400).json({ success: false, message: 'Vendor name must be 150 characters or fewer' });
            }
            // Duplicate guard, within this KYC workflow only. A Purchase vendor
            // of the same name must not stop Operations raising its own KYC —
            // an Operations user could not even open that Purchase record.
            const existing = await Vendor.findOne({
                isActive: true,
                vendorName: new RegExp(`^${escapeRegex(vendorName)}$`, 'i'),
                ...kycTypeQuery([kycType]),
            });
            if (existing && !ownsKycRecord(req.user, existing)) {
                return res.status(409).json({
                    success: false,
                    message: `A KYC request for "${vendorName}" already exists in this department. Ask your Operations Manager about it rather than generating another.`,
                });
            }
            if (existing) {
                return res.status(409).json({
                    success: false,
                    message: existing.nameIsPlaceholder
                        ? `A KYC link for "${existing.vendorName}" has already been generated and is awaiting the vendor. Use Copy KYC Link on that row instead of generating another.`
                        : `"${existing.vendorName}" is already in the vendor register. Generate the KYC link from their record instead.`,
                    data: { vendorId: existing._id, kycStatus: existing.kycStatus },
                });
            }
        }

        // Who asked for it, which is not the same as which form it opens —
        // Finance generates both, and the form type is tracked separately.
        const source = isFinanceUser(req.user)
            ? 'finance'
            : (isOperationsUser(req.user) ? 'operations' : 'purchase');

        if (!vendor) {
            // A shell record — the vendor supplies the rest through the form.
            // The team's name identifies it until then; it is flagged as
            // temporary so the vendor's form does not pre-fill it, and the
            // Legal Name they submit overwrites it (kycService.applySubmission).
            vendor = new Vendor({
                vendorName,
                nameIsPlaceholder: true,
                kycRequestName: vendorName,
                email: email || undefined,
                phone: String(req.body.phone || '').trim() || undefined,
                contactPerson: String(req.body.contactPerson || '').trim() || undefined,
                // The owning department follows the WORKFLOW, not whoever
                // clicked: an Operations KYC belongs to Operations even when
                // Finance or an administrator generated the link. Who generated
                // it is recorded separately, in kycSource.
                department: kycType,
                createdBy: req.user.id,
                createdByName: req.user.name,
                kycStatus: 'not_sent',
            });
            // Deliberately NOT logged as a separate 'created' event. This record
            // exists only because a KYC link was requested, so the
            // 'link_generated' entry added below already describes the action —
            // logging both produced two history rows for one click.
            // Adding a vendor manually (createVendor) still logs 'created',
            // because there no link is generated.
        }

        const previous = vendor.kycStatus;
        if (previous === 'approved' && !req.body.confirmReset) {
            return res.status(400).json({
                success: false,
                message: `"${vendor.vendorName}" is already approved. Re-sending the KYC form would reset that approval.`,
                requiresConfirmation: true,
            });
        }

        vendor.kycToken = Vendor.generateToken();
        // Persist the exact URL that gets shared, so it can be copied again
        // later by anyone authorised without minting a second link.
        vendor.kycLinkUrl = publicKycUrl(vendor.kycToken);
        vendor.kycLinkType = 'standard';
        supersedeOpenCorrection(vendor);
        vendor.kycTokenGeneratedAt = new Date();
        vendor.kycTokenExpiresAt = new Date(Date.now() + TOKEN_TTL_DAYS * 86400000);
        vendor.kycStatus = 'sent';
        vendor.kycLinkSentAt = new Date();
        vendor.kycType = kycType;
        vendor.department = kycType;
        vendor.kycSource = source;
        vendor.kycSourceUser = req.user.id;
        vendor.kycSourceUserName = req.user.name;

        if (previous === 'approved' || previous === 'rejected') {
            vendor.financeReview = { decision: null, remarks: '', reviewedBy: null, reviewedByName: '', reviewedAt: null };
            vendor.logKyc('reset', req.user, { fromStatus: previous, toStatus: 'sent' });
        }
        vendor.logKyc('link_generated', req.user, {
            fromStatus: previous, toStatus: 'sent',
            remarks: `${kycType === 'operations' ? 'Operations' : 'Purchase'} KYC • Source: ${source}`,
        });
        await vendor.save();

        res.status(201).json({
            success: true,
            message: `${kycType === 'operations' ? 'Operations' : 'Purchase'} KYC link generated. Share it with the vendor to collect their details.`,
            data: {
                kycLink: publicKycUrl(vendor.kycToken),
                kycStatus: vendor.kycStatus,
                kycType: vendor.kycType,
                kycSource: vendor.kycSource,
                expiresAt: vendor.kycTokenExpiresAt,
                vendor: vendor.toSafeJSON(),
            },
        });
    } catch (error) {
        console.error('Create KYC request error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    List vendors — shared between Purchase and Finance (no department filter)
// @route   GET /api/vendors
// @access  Private (purchase, finance, admin)
exports.getVendors = async (req, res) => {
    try {
        if (denyUnlessCanView(req, res)) return;

        const { search, kycStatus, kycSource, kycType, page = 1, limit = 1000 } = req.query;

        // Deliberately NOT department-scoped: Purchase, Operations and Finance
        // work the same vendor records rather than keeping duplicates.
        const filter = { isActive: true };
        if (kycStatus) filter.kycStatus = kycStatus;
        if (kycSource) filter.kycSource = kycSource;

        // Scoped by role AND by the department section being browsed, so the
        // Purchase Department shows Purchase KYC even for Finance and admins.
        Object.assign(filter, kycTypeQuery(kycScopeForRequest(req)));
        scopeToOwnKyc(filter, req.user);
        if (search && search.trim()) {
            const rx = new RegExp(escapeRegex(search.trim()), 'i');
            filter.$or = [
                { vendorName: rx }, { companyName: rx }, { contactPerson: rx },
                { email: rx }, { phone: rx }, { gstNumber: rx }, { panNumber: rx },
                // Those who may see Vendor Codes may also search by them
                ...(canManageVendorCode(req.user) ? [{ vendorCode: rx }] : []),
                // ...and the Accounts Team by their Alice reference
                ...(canManageAlice(req.user) ? [{ alice: rx }] : []),
            ];
        }

        const pageNum = parseInt(page, 10);
        const limitNum = parseInt(limit, 10);

        const [vendors, total] = await Promise.all([
            withVendorCode(Vendor.find(filter)
                .populate('createdBy', 'name username')
                .populate('financeReview.reviewedBy', 'name username')
                .sort({ createdAt: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum), req.user, '+vendorCode'),
            Vendor.countDocuments(filter),
        ]);

        res.status(200).json({
            success: true,
            data: vendors.map((v) => v.toSafeJSON(safeFor(req.user))),
            pagination: { currentPage: pageNum, totalPages: Math.ceil(total / limitNum), totalRecords: total },
        });
    } catch (error) {
        console.error('Get vendors error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Vendor / KYC statistics — powers both dashboards
// @route   GET /api/vendors/stats
// @access  Private (purchase, finance, admin)
exports.getVendorStats = async (req, res) => {
    try {
        if (denyUnlessCanView(req, res)) return;

        // Scoped exactly like the vendor list, so a department's dashboard
        // counts only that department's KYC.
        const base = scopeToOwnKyc(Object.assign({ isActive: true }, kycTypeQuery(kycScopeForRequest(req))), req.user);

        const [byStatus, bySource, byType, total, recentSubmitted, recentReviewed,
            byService, byMaterial, byLocation, byCompanySize, vehicleStats, resubmitted, pendingExpired] = await Promise.all([
            Vendor.aggregate([{ $match: base }, { $group: { _id: '$kycStatus', count: { $sum: 1 } } }]),
            Vendor.aggregate([{ $match: base }, { $group: { _id: '$kycSource', count: { $sum: 1 } } }]),
            Vendor.aggregate([{ $match: base }, { $group: { _id: '$kycType', count: { $sum: 1 } } }]),
            Vendor.countDocuments(base),
            Vendor.find({ ...base, kycStatus: { $in: ['submitted', 'under_review'] } })
                .sort({ kycSubmittedAt: -1 }).limit(10)
                .select('vendorName companyName kycStatus kycSource kycType kycSubmittedAt'),
            Vendor.find({ ...base, kycStatus: { $in: ['approved', 'rejected'] } })
                .sort({ 'financeReview.reviewedAt': -1 }).limit(10)
                .select('vendorName companyName kycStatus kycType financeReview'),
            // What vendors offer
            Vendor.aggregate([
                { $match: base }, { $unwind: '$services' },
                { $group: { _id: '$services.serviceName', count: { $sum: 1 } } },
                { $sort: { count: -1, _id: 1 } }, { $limit: 15 },
            ]),
            Vendor.aggregate([
                { $match: base }, { $unwind: '$materials' },
                { $group: { _id: '$materials.materialName', count: { $sum: 1 } } },
                { $sort: { count: -1, _id: 1 } }, { $limit: 15 },
            ]),
            // Where they operate — counted per state, with the distinct cities
            Vendor.aggregate([
                { $match: base }, { $unwind: '$serviceLocations' },
                { $group: {
                    _id: '$serviceLocations.state',
                    count: { $sum: 1 },
                    cities: { $addToSet: '$serviceLocations.cities' },
                } },
                { $sort: { count: -1, _id: 1 } }, { $limit: 20 },
            ]),
            Vendor.aggregate([
                { $match: { ...base, companySize: { $nin: [null, ''] } } },
                { $group: { _id: '$companySize', count: { $sum: 1 } } },
                { $sort: { _id: 1 } },
            ]),
            Vendor.aggregate([
                { $match: { ...base, numberOfVehicles: { $gt: 0 } } },
                { $group: { _id: null, fleet: { $sum: '$numberOfVehicles' }, vendors: { $sum: 1 } } },
            ]),
            // Back with Finance after at least one correction round
            Vendor.countDocuments({
                ...base, kycStatus: { $in: ['submitted', 'under_review'] }, 'kycCorrections.0': { $exists: true },
            }),
            // Of the links still waiting for the vendor, those that have expired:
            // the vendor can no longer submit until a new link is generated
            Vendor.countDocuments({ ...base, kycStatus: 'sent', kycTokenExpiresAt: { $lte: new Date() } }),
        ]);

        const statusCounts = {
            not_sent: 0, sent: 0, submitted: 0, under_review: 0, approved: 0, rejected: 0,
            correction_required: 0, correction_sent: 0,
        };
        byStatus.forEach((s) => { if (s._id) statusCounts[s._id] = s.count; });

        // Every record falls in exactly one bucket, so the buckets always add
        // up to `total`. Dashboards built from them cannot lose records — not
        // even if a status is added later, which would land in `other`.
        const BUCKET_OF = {
            not_sent: 'awaitingVendor', sent: 'awaitingVendor',
            submitted: 'withFinance', under_review: 'withFinance',
            correction_required: 'sentBackForCorrection', correction_sent: 'sentBackForCorrection',
            approved: 'approved', rejected: 'rejected',
        };
        const buckets = { awaitingVendor: 0, withFinance: 0, sentBackForCorrection: 0, approved: 0, rejected: 0, other: 0 };
        byStatus.forEach((s) => { buckets[BUCKET_OF[s._id] || 'other'] += s.count; });

        const sourceCounts = { purchase: 0, finance: 0, operations: 0 };
        bySource.forEach((s) => { if (s._id) sourceCounts[s._id] = s.count; });

        // A record with no kycType predates the Operations split — count it
        // as Purchase so the two type figures always add up to the total.
        const typeCounts = { purchase: 0, operations: 0 };
        byType.forEach((t) => {
            if (t._id === 'operations') typeCounts.operations += t.count;
            else typeCounts.purchase += t.count;
        });

        // Flatten the per-state city arrays into one distinct, sorted list
        const locations = byLocation.map((l) => {
            const cities = [...new Set((l.cities || []).flat().filter(Boolean))].sort();
            return { state: l._id, vendors: l.count, cities, cityCount: cities.length };
        });

        res.status(200).json({
            success: true,
            data: {
                total,
                ...statusCounts,
                // Everything a KYC link has ever been raised for
                kycRequests: total - statusCounts.not_sent,
                // Sent but nothing back from the vendor yet
                pendingKyc: statusCounts.sent,
                // Anything Finance still has to act on
                awaitingReview: statusCounts.submitted + statusCounts.under_review,
                // Sent back by Finance, not yet resubmitted by the vendor
                awaitingCorrection: statusCounts.correction_required + statusCounts.correction_sent,
                // Of those awaiting review, the ones resubmitted after a correction
                resubmittedAfterCorrection: resubmitted,
                pendingExpired,
                buckets,
                bySource: sourceCounts,
                byType: typeCounts,
                recentSubmitted,
                recentApprovals: recentReviewed.filter((v) => v.kycStatus === 'approved'),
                recentRejections: recentReviewed.filter((v) => v.kycStatus === 'rejected'),
                // Operations-facing summaries
                byService: byService.map((s) => ({ name: s._id, count: s.count })),
                byMaterial: byMaterial.map((m) => ({ name: m._id, count: m.count })),
                byLocation: locations,
                byCompanySize: byCompanySize.map((c) => ({ size: c._id, count: c.count })),
                fleet: vehicleStats[0]
                    ? { vehicles: vehicleStats[0].fleet, vendors: vehicleStats[0].vendors }
                    : { vehicles: 0, vendors: 0 },
            },
        });
    } catch (error) {
        console.error('Get vendor stats error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Get a single vendor, including KYC documents and history
// @route   GET /api/vendors/:id
// @access  Private (purchase, finance, admin)
exports.getVendor = async (req, res) => {
    try {
        if (denyUnlessCanView(req, res)) return;

        const vendor = await withVendorCode(Vendor.findById(req.params.id)
            .populate('createdBy', 'name username')
            .populate('financeReview.reviewedBy', 'name username')
            .populate('kycHistory.byUser', 'name username'), req.user, `${VENDOR_CODE_FIELDS} +vendorCodeHistory`);

        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });
        if (denyUnlessCanAccessKyc(req, res, vendor)) return;

        // Documents come back with short-lived signed view/download URLs. The
        // permission check above is what authorises issuing them — a raw
        // Cloudinary URL on its own will not fetch the file.
        const safe = withSignedDocuments(vendor, safeFor(req.user));

        // Whoever can manage the vendor may also retrieve the live link to re-share
        if (canGenerateKycLink(req.user) && vendor.kycToken) {
            safe.kycLink = publicKycUrl(vendor.kycToken);
        }

        res.status(200).json({ success: true, data: safe });
    } catch (error) {
        console.error('Get vendor error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Update vendor details
// @route   PUT /api/vendors/:id
// @access  Private (admin, purchase_manager, finance)
exports.updateVendor = async (req, res) => {
    try {
        if (denyUnlessCanEdit(req, res)) return;

        const vendor = await Vendor.findById(req.params.id);
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

        EDITABLE.forEach((f) => {
            if (req.body[f] !== undefined) vendor[f] = req.body[f];
        });
        vendor.logKyc('updated', req.user);
        await vendor.save();

        res.status(200).json({
            success: true,
            message: 'Vendor updated successfully',
            data: vendor.toSafeJSON(),
        });
    } catch (error) {
        console.error('Update vendor error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Soft-delete a vendor (Admin only)
// @route   DELETE /api/vendors/:id
// @access  Private/Admin
exports.deleteVendor = async (req, res) => {
    try {
        const vendor = await Vendor.findById(req.params.id);
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });
        vendor.isActive = false;
        await vendor.save();
        res.status(200).json({ success: true, message: 'Vendor deleted successfully' });
    } catch (error) {
        console.error('Delete vendor error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Return the KYC link ALREADY saved against this vendor.
//
//          Deliberately read-only: a user who forgot to copy the link when it
//          was generated can retrieve the same one rather than minting a
//          second, which would invalidate the link the vendor already has.
//
// @route   GET /api/vendors/:id/kyc-link
// @access  Private (anyone who could have generated it, for that KYC type)
exports.getSavedKycLink = async (req, res) => {
    try {
        if (denyUnlessCanView(req, res)) return;

        const vendor = await Vendor.findById(req.params.id)
            .select('vendorName companyName kycToken kycLinkUrl kycType kycStatus '
                + 'kycSource kycSourceUserName kycTokenGeneratedAt kycTokenExpiresAt '
                + 'kycLinkSentAt kycSubmittedAt nameIsPlaceholder kycRequestName kycLinkType ' + OWNER_FIELDS);
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });
        if (denyUnlessCanAccessKyc(req, res, vendor)) return;

        const kycType = vendor.kycType || DEFAULT_KYC_TYPE;
        // Reading a link is the same privilege as creating one
        if (!canGenerateKycLink(req.user, kycType)) {
            return res.status(403).json({
                success: false,
                message: 'You are not allowed to view KYC links for this workflow',
            });
        }

        // Older records were saved before the URL was stored, so rebuild from
        // the token when needed.
        const link = vendor.kycLinkUrl || (vendor.kycToken ? publicKycUrl(vendor.kycToken) : null);
        if (!link) {
            return res.status(404).json({
                success: false,
                message: 'No KYC link has been generated for this vendor yet.',
            });
        }

        const expired = !!vendor.kycTokenExpiresAt && vendor.kycTokenExpiresAt < new Date();

        res.status(200).json({
            success: true,
            data: {
                kycLink: link,
                kycType,
                kycTypeLabel: kycType === 'operations' ? 'Operations KYC' : 'Purchase KYC',
                // Internal staff see the name their team entered; an old
                // auto-generated "Awaiting KYC ..." id is still left blank
                vendorName: vendor.nameIsPlaceholder ? (vendor.kycRequestName || '') : (vendor.vendorName || ''),
                companyName: vendor.companyName || '',
                kycStatus: vendor.kycStatus,
                generatedBy: vendor.kycSourceUserName || '',
                generatedDepartment: vendor.kycSource || null,
                generatedAt: vendor.kycTokenGeneratedAt,
                expiresAt: vendor.kycTokenExpiresAt,
                lastSentAt: vendor.kycLinkSentAt,
                submittedAt: vendor.kycSubmittedAt,
                expired,
                // 'correction' when the saved link is a Correction KYC Link
                linkType: vendor.kycLinkType || 'standard',
                // A submitted form can no longer be filled in again
                usable: !expired && (['sent', 'not_sent'].includes(vendor.kycStatus)
                    || (vendor.kycStatus === 'correction_sent' && vendor.kycLinkType === 'correction')),
            },
        });
    } catch (error) {
        console.error('Get saved KYC link error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Generate (or regenerate) the vendor's public KYC form link.
//          The generating department is recorded as the KYC source.
// @route   POST /api/vendors/:id/kyc-link
// @access  Private (admin, purchase_manager, finance)
exports.generateKycLink = async (req, res) => {
    try {
        const vendor = await Vendor.findById(req.params.id);
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });
        if (denyUnlessOwnsKyc(req, res, vendor)) return;

        // Regenerating keeps the vendor on the form they were already on unless
        // the caller explicitly asks for the other one.
        const asked = String(req.body?.kycType || '').trim();
        const kycType = isValidKycType(asked) ? asked : (vendor.kycType || DEFAULT_KYC_TYPE);
        if (denyUnlessCanGenerateLink(req, res, kycType)) return;

        // An approved vendor should not be silently re-opened for editing.
        // Regenerating is allowed, but it is an explicit act that resets status.
        const wasApproved = vendor.kycStatus === 'approved';
        if (wasApproved && !req.body.confirmReset) {
            return res.status(400).json({
                success: false,
                message: 'This vendor is already approved. Re-send the KYC form only if you intend to reset its approved status.',
                requiresConfirmation: true,
            });
        }

        const previous = vendor.kycStatus;
        vendor.kycToken = Vendor.generateToken();
        vendor.kycLinkUrl = publicKycUrl(vendor.kycToken);
        vendor.kycLinkType = 'standard';
        supersedeOpenCorrection(vendor);
        vendor.kycTokenGeneratedAt = new Date();
        vendor.kycTokenExpiresAt = new Date(Date.now() + TOKEN_TTL_DAYS * 86400000);
        vendor.kycStatus = 'sent';
        vendor.kycLinkSentAt = new Date();
        vendor.kycType = kycType;
        // The record belongs to the workflow's department...
        vendor.department = kycType;
        // ...while kycSource records the department of whoever generated it
        vendor.kycSource = isFinanceUser(req.user)
            ? 'finance'
            : (isOperationsUser(req.user) ? 'operations' : 'purchase');
        vendor.kycSourceUser = req.user.id;
        vendor.kycSourceUserName = req.user.name;

        // A regenerated link invalidates the previous review
        if (previous === 'approved' || previous === 'rejected') {
            vendor.financeReview = { decision: null, remarks: '', reviewedBy: null, reviewedByName: '', reviewedAt: null };
            vendor.logKyc('reset', req.user, { fromStatus: previous, toStatus: 'sent' });
        }
        vendor.logKyc('link_generated', req.user, {
            fromStatus: previous, toStatus: 'sent',
            remarks: `${kycType === 'operations' ? 'Operations' : 'Purchase'} KYC • Source: ${vendor.kycSource}`,
        });
        await vendor.save();

        res.status(200).json({
            success: true,
            message: `${kycType === 'operations' ? 'Operations' : 'Purchase'} KYC link generated`,
            data: {
                kycLink: publicKycUrl(vendor.kycToken),
                kycStatus: vendor.kycStatus,
                kycType: vendor.kycType,
                kycSource: vendor.kycSource,
                expiresAt: vendor.kycTokenExpiresAt,
                vendor: vendor.toSafeJSON(),
            },
        });
    } catch (error) {
        console.error('Generate KYC link error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Record that the KYC link was shared with the vendor
// @route   POST /api/vendors/:id/kyc-link/sent
// @access  Private (admin, purchase_manager, finance)
exports.markKycLinkSent = async (req, res) => {
    try {
        const vendor = await Vendor.findById(req.params.id);
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });
        if (denyUnlessOwnsKyc(req, res, vendor)) return;
        // Checked against the vendor's own workflow, so the Operations team can
        // record sharing an Operations link (the check used to assume Purchase)
        if (denyUnlessCanGenerateLink(req, res, vendor.kycType || DEFAULT_KYC_TYPE)) return;
        if (!vendor.kycToken) {
            return res.status(400).json({ success: false, message: 'Generate a KYC link first' });
        }

        vendor.kycLinkSentAt = new Date();
        if (vendor.kycStatus === 'not_sent') vendor.kycStatus = 'sent';
        vendor.logKyc('link_sent', req.user, {
            toStatus: vendor.kycStatus,
            remarks: req.body.method ? `Shared via ${req.body.method}` : undefined,
        });
        await vendor.save();

        res.status(200).json({ success: true, message: 'Marked as sent', data: vendor.toSafeJSON() });
    } catch (error) {
        console.error('Mark KYC link sent error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Move a submitted KYC into "Under Review" (Finance only)
// @route   POST /api/vendors/:id/kyc/review
// @access  Private (admin, finance)
exports.startKycReview = async (req, res) => {
    try {
        if (!canReviewKyc(req.user)) {
            return res.status(403).json({
                success: false,
                message: 'Only the Finance department can review vendor KYC',
            });
        }

        const vendor = await withVendorCode(Vendor.findById(req.params.id), req.user);
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });
        if (vendor.kycStatus !== 'submitted') {
            return res.status(400).json({
                success: false,
                message: `KYC cannot be moved to review from "${vendor.kycStatus}"`,
            });
        }

        vendor.kycStatus = 'under_review';
        vendor.logKyc('under_review', req.user, { fromStatus: 'submitted', toStatus: 'under_review' });
        await vendor.save();

        res.status(200).json({ success: true, message: 'KYC moved to Under Review', data: vendor.toSafeJSON(safeFor(req.user)) });
    } catch (error) {
        console.error('Start KYC review error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Approve or reject a vendor's KYC. FINANCE ONLY — Purchase users,
//          including Purchase Managers, are deliberately refused here.
// @route   POST /api/vendors/:id/kyc/decision
// @access  Private (admin, finance)
exports.decideKyc = async (req, res) => {
    try {
        if (!canReviewKyc(req.user)) {
            return res.status(403).json({
                success: false,
                message: 'Only the Finance department can approve or reject vendor KYC',
            });
        }

        const { decision, remarks } = req.body;
        if (!['approved', 'rejected'].includes(decision)) {
            return res.status(400).json({ success: false, message: 'Decision must be "approved" or "rejected"' });
        }
        if (decision === 'rejected' && !(remarks || '').trim()) {
            return res.status(400).json({ success: false, message: 'A reason is required when rejecting a KYC' });
        }

        const vendor = await withVendorCode(Vendor.findById(req.params.id), req.user);
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });
        if (!['submitted', 'under_review'].includes(vendor.kycStatus)) {
            return res.status(400).json({
                success: false,
                message: `Only a submitted KYC can be decided. Current status: "${vendor.kycStatus}".`,
            });
        }

        const from = vendor.kycStatus;
        vendor.kycStatus = decision;
        vendor.financeReview = {
            reviewedBy: req.user.id,
            reviewedByName: req.user.name,
            reviewedAt: new Date(),
            decision,
            remarks: (remarks || '').trim(),
        };
        vendor.logKyc(decision, req.user, { fromStatus: from, toStatus: decision, remarks: (remarks || '').trim() });
        await vendor.save();

        // Tell Purchase the outcome
        await notifyRoles(PURCHASE_ROLES, {
            type: decision === 'approved' ? 'vendor_kyc_approved' : 'vendor_kyc_rejected',
            vendor: vendor._id,
            companyName: vendor.companyName || vendor.vendorName,
            salesPerson: req.user.id,
            salesPersonName: req.user.name,
            remark: decision === 'rejected' ? vendor.financeReview.remarks : 'Vendor is approved for transactions',
            department: 'purchase',
        });
        // And mirror it to admins
        await notify({
            type: decision === 'approved' ? 'vendor_kyc_approved' : 'vendor_kyc_rejected',
            vendor: vendor._id,
            companyName: vendor.companyName || vendor.vendorName,
            salesPersonName: req.user.name,
            remark: vendor.financeReview.remarks,
            forRole: 'admin',
            department: 'purchase',
        });

        res.status(200).json({
            success: true,
            message: `Vendor KYC ${decision}`,
            data: vendor.toSafeJSON(safeFor(req.user)),
        });
    } catch (error) {
        console.error('Decide KYC error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// ---------------------------------------------------------------------------
// Correction / resubmission
//
//   Finance sends a submitted KYC back  ->  correction_required
//   The owning department generates a Correction KYC Link naming the details
//   and documents to fix                ->  correction_sent
//   The vendor resubmits only those     ->  submitted (Finance reviews again)
// ---------------------------------------------------------------------------

const departmentOf = (vendor) => (vendor.kycType === 'operations' ? 'operations' : 'purchase');
const departmentLabelOf = (vendor) => (vendor.kycType === 'operations' ? 'Operations Department' : 'Purchase Department');

// A Correction KYC Link is generated only for a KYC Finance has sent back and
// the vendor has not yet resubmitted.
const denyUnlessCorrectionOpen = (res, vendor) => {
    const round = vendor.openCorrection();
    if (round && ['correction_required', 'correction_sent'].includes(vendor.kycStatus)) return null;
    res.status(400).json({
        success: false,
        message: 'Finance has not sent this KYC back for correction, so a Correction KYC Link cannot be generated.',
    });
    return true;
};

const denyUnlessCanCorrect = (req, res, vendor) => {
    if (canGenerateCorrectionLink(req.user, vendor.kycType || DEFAULT_KYC_TYPE)) return false;
    res.status(403).json({
        success: false,
        message: `Only the ${departmentLabelOf(vendor)} can generate a Correction KYC Link for this vendor.`,
    });
    return true;
};

// @desc    Finance sends a submitted KYC back to the department that owns it,
//          explaining what needs correcting. The KYC is NOT approved.
// @route   POST /api/vendors/:id/kyc/correction-request
// @access  Private (Finance, admin, director)
exports.requestKycCorrection = async (req, res) => {
    try {
        if (!canReviewKyc(req.user)) {
            return res.status(403).json({
                success: false,
                message: 'Only the Finance department can send a KYC back for correction',
            });
        }

        const remarks = String(req.body?.remarks || '').trim();
        if (!remarks) {
            return res.status(400).json({ success: false, message: 'Explain what needs to be corrected before sending the KYC back' });
        }
        if (remarks.length > MAX_CORRECTION_TEXT) {
            return res.status(400).json({ success: false, message: `Keep the remarks under ${MAX_CORRECTION_TEXT} characters` });
        }

        const vendor = await withVendorCode(Vendor.findById(req.params.id), req.user);
        if (!vendor || !vendor.isActive) return res.status(404).json({ success: false, message: 'Vendor not found' });
        if (!['submitted', 'under_review'].includes(vendor.kycStatus)) {
            return res.status(400).json({
                success: false,
                message: `Only a submitted KYC can be sent back for correction. Current status: "${vendor.kycStatus.replace(/_/g, ' ')}".`,
            });
        }

        const from = vendor.kycStatus;
        const round = {
            round: (vendor.kycCorrections || []).length + 1,
            status: 'requested',
            remarks,
            requestedBy: req.user.id,
            requestedByName: req.user.name,
            requestedAt: new Date(),
        };
        if (vendor.kycCorrections) vendor.kycCorrections.push(round);
        else vendor.kycCorrections = [round];

        vendor.kycStatus = 'correction_required';
        vendor.logKyc('correction_requested', req.user, {
            fromStatus: from,
            toStatus: 'correction_required',
            remarks: `Round ${round.round}: ${remarks}`,
        });
        await vendor.save();

        // Tell the department that owns this KYC, and mirror it to admins
        const department = departmentOf(vendor);
        const payload = {
            type: 'vendor_kyc_correction_requested',
            vendor: vendor._id,
            companyName: vendor.companyName || vendor.vendorName,
            salesPerson: req.user.id,
            salesPersonName: req.user.name,
            remark: remarks,
            department,
        };
        await notifyRoles((department === 'operations' ? OPERATIONS_ROLES : PURCHASE_ROLES)
            .filter((role) => !seesOnlyOwnKyc({ role })), payload);
        // An Operations Executive hears only about their own vendors
        const raisedBy = vendor.kycSourceUser && await User.findById(vendor.kycSourceUser).select('_id role isActive');
        if (raisedBy?.isActive && seesOnlyOwnKyc(raisedBy)) {
            await notify({ ...payload, forUser: raisedBy._id, forRole: 'none' });
        }
        await notify({ ...payload, forRole: 'admin' });

        res.status(200).json({
            success: true,
            message: `KYC sent back to the ${departmentLabelOf(vendor)} for correction`,
            data: vendor.toSafeJSON(safeFor(req.user)),
        });
    } catch (error) {
        console.error('Request KYC correction error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    What a Correction KYC Link can ask for on this vendor's form, and
//          Finance's remarks for the correction in progress
// @route   GET /api/vendors/:id/kyc/correction
// @access  Private (owning department, admin, director)
exports.getCorrectionOptions = async (req, res) => {
    try {
        const vendor = await Vendor.findById(req.params.id);
        if (!vendor || !vendor.isActive) return res.status(404).json({ success: false, message: 'Vendor not found' });
        if (denyUnlessCanAccessKyc(req, res, vendor)) return;
        if (denyUnlessCanCorrect(req, res, vendor)) return;
        if (denyUnlessCorrectionOpen(res, vendor)) return;

        const round = vendor.openCorrection();
        res.status(200).json({
            success: true,
            data: {
                vendorName: vendor.vendorName,
                kycType: vendor.kycType || DEFAULT_KYC_TYPE,
                kycStatus: vendor.kycStatus,
                fields: correctionFieldsFor(vendor.kycType).map(({ key, label, type, isTemplate }) => ({
                    key, label, type, ...(type === 'document' ? { isTemplate } : {}),
                })),
                correction: {
                    round: round.round,
                    status: round.status,
                    remarks: round.remarks,
                    requestedByName: round.requestedByName,
                    requestedAt: round.requestedAt,
                    fields: round.fields || [],
                    vendorNote: round.vendorNote || '',
                    linkGeneratedByName: round.linkGeneratedByName,
                    linkGeneratedAt: round.linkGeneratedAt,
                },
            },
        });
    } catch (error) {
        console.error('Get correction options error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Generate a Correction KYC Link that asks the vendor to resubmit only
//          the selected details and documents. Generating again (before the
//          vendor resubmits) replaces the previous correction link.
// @route   POST /api/vendors/:id/kyc/correction-link
// @access  Private (owning department, admin, director)
exports.generateCorrectionLink = async (req, res) => {
    try {
        const vendor = await Vendor.findById(req.params.id);
        if (!vendor || !vendor.isActive) return res.status(404).json({ success: false, message: 'Vendor not found' });
        if (denyUnlessCanAccessKyc(req, res, vendor)) return;
        if (denyUnlessCanCorrect(req, res, vendor)) return;
        if (denyUnlessCorrectionOpen(res, vendor)) return;

        const requested = Array.isArray(req.body?.fields) ? req.body.fields.map((f) => String(f).trim()) : [];
        const options = correctionFieldsFor(vendor.kycType);
        const known = new Set(options.map((o) => o.key));
        const unknown = requested.filter((f) => !known.has(f));
        if (unknown.length) {
            return res.status(400).json({
                success: false,
                message: `Not part of this vendor's KYC form: ${unknown.join(', ')}`,
            });
        }
        // Stored in form order, whatever order they were ticked in
        const wanted = new Set(requested);
        const selected = options.filter((o) => wanted.has(o.key));
        if (!selected.length) {
            return res.status(400).json({ success: false, message: 'Select at least one field or document for correction' });
        }

        const vendorNote = String(req.body?.vendorNote || '').trim();
        if (vendorNote.length > MAX_CORRECTION_TEXT) {
            return res.status(400).json({ success: false, message: `Keep the note under ${MAX_CORRECTION_TEXT} characters` });
        }

        const round = vendor.openCorrection();
        const previous = vendor.kycStatus;
        const regenerated = round.status === 'link_generated';

        // A fresh token, so any earlier correction link stops working
        vendor.kycToken = Vendor.generateToken();
        vendor.kycLinkUrl = publicKycUrl(vendor.kycToken);
        vendor.kycLinkType = 'correction';
        vendor.kycTokenGeneratedAt = new Date();
        vendor.kycTokenExpiresAt = new Date(Date.now() + TOKEN_TTL_DAYS * 86400000);
        vendor.kycLinkSentAt = new Date();
        vendor.kycStatus = 'correction_sent';

        round.status = 'link_generated';
        round.fields = selected.map((o) => o.key);
        round.vendorNote = vendorNote || undefined;
        round.linkGeneratedBy = req.user.id;
        round.linkGeneratedByName = req.user.name;
        round.linkGeneratedAt = new Date();

        vendor.logKyc('correction_link_generated', req.user, {
            fromStatus: previous,
            toStatus: 'correction_sent',
            remarks: `Round ${round.round}${regenerated ? ' (replaces the previous correction link)' : ''}: ${selected.map((o) => o.label).join(', ')}`,
        });
        await vendor.save();

        res.status(201).json({
            success: true,
            message: 'Correction KYC Link generated. Share it with the vendor.',
            data: {
                kycLink: vendor.kycLinkUrl,
                linkType: 'correction',
                kycType: vendor.kycType || DEFAULT_KYC_TYPE,
                expiresAt: vendor.kycTokenExpiresAt,
                fields: selected.map(({ key, label, type }) => ({ key, label, type })),
                round: round.round,
                vendor: vendor.toSafeJSON(),
            },
        });
    } catch (error) {
        console.error('Generate correction link error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

module.exports.publicKycUrl = publicKycUrl;
// @desc    Set the Accounts Team's "Alice" reference on a vendor (empty clears it)
// @route   PUT /api/vendors/:id/alice
// @access  Private (Accounts Team, Admin, Director)
exports.setAlice = async (req, res) => {
    try {
        if (!canManageAlice(req.user)) {
            return res.status(403).json({ success: false, message: 'Only the Accounts Team, Admin or Director can set this field' });
        }
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(404).json({ success: false, message: 'Vendor not found' });
        }
        const raw = req.body?.alice;
        if (raw !== undefined && raw !== null && typeof raw !== 'string') {
            return res.status(400).json({ success: false, message: 'Alice must be text' });
        }
        const value = String(raw ?? '').trim().replace(/\s+/g, ' ');
        if (value.length > ALICE_MAX_LENGTH) {
            return res.status(400).json({ success: false, message: `Keep Alice to ${ALICE_MAX_LENGTH} characters or fewer` });
        }

        // Only these fields are written: the vendor's KYC data, status and
        // history are untouched, and its "last updated" date stays as it was.
        const now = new Date();
        const update = value
            ? { $set: { alice: value, aliceUpdatedAt: now, aliceUpdatedBy: req.user._id, aliceUpdatedByName: req.user.name } }
            : { $unset: { alice: '' }, $set: { aliceUpdatedAt: now, aliceUpdatedBy: req.user._id, aliceUpdatedByName: req.user.name } };
        const vendor = await Vendor.findOneAndUpdate({ _id: req.params.id, isActive: true }, update, {
            new: true, timestamps: false, projection: 'alice aliceUpdatedAt aliceUpdatedByName',
        });
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

        res.status(200).json({
            success: true,
            message: value ? 'Alice saved' : 'Alice cleared',
            data: {
                _id: vendor._id,
                alice: vendor.alice || '',
                aliceUpdatedAt: vendor.aliceUpdatedAt,
                aliceUpdatedByName: vendor.aliceUpdatedByName,
            },
        });
    } catch (error) {
        console.error('Set Alice error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

module.exports.notifyRoles = notifyRoles;
module.exports.TOKEN_TTL_DAYS = TOKEN_TTL_DAYS;
