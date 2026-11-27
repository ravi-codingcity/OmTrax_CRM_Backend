const mongoose = require('mongoose');
const PurchaseEntry = require('../models/PurchaseEntry');
const StockBalance = require('../models/StockBalance');
const StockMovement = require('../models/StockMovement');
const { MOVEMENT_TYPES } = require('../models/StockMovement');
const { listLocations } = require('./storageLocationController');
const { notifyCreator } = require('../services/purchaseNotifications');
const W = require('../services/warehouseService');

// Warehouse Department: incoming stock (purchase entries awaiting receipt),
// stock by location, dispatches, returns, adjustments and the movement ledger.
//
// Every figure is read from MongoDB — StockBalance for what is held now,
// StockMovement for what happened, PurchaseEntry for what is still on its
// way. Warehouse users see their own location (their `branch`); Admin and
// Director see all locations.

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const round = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const pageParams = (q, defLimit = 50) => {
    const page = Math.max(1, parseInt(q.page, 10) || 1);
    const limit = Math.min(500, Math.max(1, parseInt(q.limit, 10) || defLimit));
    return { page, limit, skip: (page - 1) * limit };
};

const fail = (res, error, label) => {
    if (error instanceof W.WarehouseError) {
        return res.status(error.status).json({ success: false, message: error.message, ...error.extra });
    }
    console.error(`${label} error:`, error);
    return res.status(500).json({ success: false, message: 'Server error', error: error.message });
};

// Who is looking, and at what
const scopeInfo = (user) => ({
    allLocations: W.seesAllLocations(user),
    location: W.seesAllLocations(user) ? null : (user.branch || '').trim() || null,
    noLocation: !W.seesAllLocations(user) && !W.userLocationKey(user),
});

// A location filter from the query — only Admin / Director may pick one
const locationFilter = (req, field = 'locationKey') => {
    const scope = W.balanceScope(req.user, field);
    if (W.seesAllLocations(req.user) && W.normalizeKey(req.query.location)) {
        scope[field] = W.normalizeKey(req.query.location);
    }
    return scope;
};

const entryLocationFilter = (req) => {
    const scope = W.entryScope(req.user);
    if (W.seesAllLocations(req.user) && W.normalizeKey(req.query.location)) {
        scope.storageLocation = W.nameRegex(req.query.location);
    }
    return scope;
};

const RECEIPT_STATUS_FILTER = {
    open: { $in: W.OPEN_RECEIPT_STATUSES },
    pending: { $in: ['pending', null] },
    partially_received: 'partially_received',
    received: 'received',
    not_received: 'not_received',
};

// @desc    Storage locations (the shared master) and the caller's own location
// @route   GET /api/warehouse/locations
exports.getLocations = async (req, res) => {
    try {
        const list = await listLocations(W.MASTER_DEPARTMENT);
        res.status(200).json({ success: true, data: list, scope: scopeInfo(req.user) });
    } catch (error) {
        fail(res, error, 'Warehouse locations');
    }
};

// @desc    Warehouse dashboard
// @route   GET /api/warehouse/stats
exports.getStats = async (req, res) => {
    try {
        const user = req.user;
        const bScope = locationFilter(req);
        const eScope = { ...W.entryBase(), ...entryLocationFilter(req) };

        const [balances, openEntries, dispatchAgg, statusAgg, recent] = await Promise.all([
            StockBalance.find(bScope).lean(),
            PurchaseEntry.find({ ...eScope, receiptStatus: { $in: W.OPEN_RECEIPT_STATUSES } })
                .select('itemName storageLocation unit quantityPurchased quantityReceived receiptStatus')
                .lean(),
            StockMovement.aggregate([
                { $match: { type: 'dispatch', ...bScope } },
                { $group: { _id: null, dispatched: { $sum: '$quantity' }, returned: { $sum: '$returnedQuantity' }, count: { $sum: 1 } } },
            ]),
            PurchaseEntry.aggregate([
                { $match: eScope },
                { $group: { _id: '$receiptStatus', n: { $sum: 1 } } },
            ]),
            StockMovement.find(bScope).sort({ createdAt: -1 }).limit(10).lean(),
        ]);

        const sum = (rows, f) => round(rows.reduce((n, r) => n + (r[f] || 0), 0));
        const statusCount = (s) => statusAgg.filter((g) => (s === 'pending' ? g._id === 'pending' || g._id == null : g._id === s))
            .reduce((n, g) => n + g.n, 0);

        // By location
        const byLocation = new Map();
        const locRow = (key, name) => {
            if (!byLocation.has(key)) {
                byLocation.set(key, {
                    locationName: name, lines: 0, materials: new Set(), available: 0,
                    received: 0, dispatched: 0, returned: 0, incoming: 0, pendingDeliveries: 0,
                });
            }
            return byLocation.get(key);
        };
        // By material (one row per material and unit)
        const byMaterial = new Map();
        const matRow = (key, name, unit) => {
            if (!byMaterial.has(key)) {
                byMaterial.set(key, {
                    itemName: name, unit, available: 0, received: 0, dispatched: 0, returned: 0,
                    incoming: 0, locations: [],
                });
            }
            return byMaterial.get(key);
        };

        balances.forEach((b) => {
            const l = locRow(b.locationKey, b.locationName);
            l.lines += 1;
            l.materials.add(b.itemKey);
            l.available += b.quantity || 0;
            l.received += b.totalReceived || 0;
            l.dispatched += b.totalDispatched || 0;
            l.returned += b.totalReturned || 0;
            const m = matRow(`${b.itemKey}|${b.unitKey}`, b.itemName, b.unit);
            m.available += b.quantity || 0;
            m.received += b.totalReceived || 0;
            m.dispatched += b.totalDispatched || 0;
            m.returned += b.totalReturned || 0;
            m.locations.push({ locationName: b.locationName, quantity: round(b.quantity), balanceId: b._id });
        });

        let incomingQty = 0;
        openEntries.forEach((e) => {
            const outstanding = W.outstandingOf(e);
            incomingQty += outstanding;
            const lKey = W.normalizeKey(e.storageLocation) || '(none)';
            const l = locRow(lKey, (e.storageLocation || '').trim() || 'No location set');
            l.incoming += outstanding;
            l.pendingDeliveries += 1;
            const m = matRow(`${W.normalizeKey(e.itemName)}|${W.unitKey(e.unit)}`, (e.itemName || '').trim(), W.displayUnit(e.unit));
            m.incoming += outstanding;
        });

        const out = dispatchAgg[0] || { dispatched: 0, returned: 0, count: 0 };
        const materials = new Set(balances.map((b) => b.itemKey));

        // Purchases received before the Warehouse existed that have not yet been
        // brought into stock by scripts/migrateWarehouse.js (Admin / Director only)
        let legacyUnmigrated = 0;
        if (W.seesAllLocations(user)) {
            legacyUnmigrated = await PurchaseEntry.countDocuments({
                ...W.entryBase(),
                $or: [
                    { receiptStatus: 'received', quantityReceived: { $exists: false } },
                    { receiptStatus: { $exists: false }, $or: [{ 'dispatches.0': { $exists: true } }, { 'returns.0': { $exists: true } }] },
                ],
            });
        }

        res.status(200).json({
            success: true,
            scope: scopeInfo(user),
            data: {
                availableStock: sum(balances, 'quantity'),
                incomingStock: round(incomingQty),
                outgoingStock: round(out.dispatched - out.returned), // dispatched and not yet back
                totalMaterials: materials.size,
                stockLines: balances.length,
                stockReceived: sum(balances, 'totalReceived'),
                stockDispatched: sum(balances, 'totalDispatched'),
                stockReturned: sum(balances, 'totalReturned'),
                stockAdjustedIn: sum(balances, 'totalAdjustedIn'),
                stockAdjustedOut: sum(balances, 'totalAdjustedOut'),
                pendingConfirmation: openEntries.length,
                partiallyReceived: statusCount('partially_received'),
                receivedEntries: statusCount('received'),
                notReceivedEntries: statusCount('not_received'),
                dispatchCount: out.count,
                lowStockLines: balances.filter((b) => b.quantity > 0 && b.quantity <= 5).length,
                outOfStockLines: balances.filter((b) => (b.quantity || 0) <= 0).length,
                locationSummary: [...byLocation.values()]
                    .map((l) => ({
                        ...l, materials: l.materials.size,
                        available: round(l.available), received: round(l.received), dispatched: round(l.dispatched),
                        returned: round(l.returned), incoming: round(l.incoming),
                    }))
                    .sort((a, b) => a.locationName.localeCompare(b.locationName)),
                materialSummary: [...byMaterial.values()]
                    .map((m) => ({
                        ...m, available: round(m.available), received: round(m.received), dispatched: round(m.dispatched),
                        returned: round(m.returned), incoming: round(m.incoming),
                        locations: m.locations.sort((a, b) => b.quantity - a.quantity),
                    }))
                    .sort((a, b) => a.itemName.localeCompare(b.itemName)),
                recentMovements: recent,
                legacyUnmigrated,
            },
        });
    } catch (error) {
        fail(res, error, 'Warehouse stats');
    }
};

// @desc    Incoming stock: purchase entries as the Warehouse sees them
// @route   GET /api/warehouse/incoming?status=open|pending|partially_received|received|not_received|all
exports.getIncoming = async (req, res) => {
    try {
        const { status = 'open', search } = req.query;
        const { page, limit, skip } = pageParams(req.query);
        const base = { ...W.entryBase(), ...entryLocationFilter(req) };
        if (search && String(search).trim()) {
            const rx = new RegExp(escapeRegex(String(search).trim()), 'i');
            base.$or = [{ itemName: rx }, { supplier: rx }, { invoiceNumber: rx }, { storageLocation: rx }];
        }
        const filter = { ...base };
        if (RECEIPT_STATUS_FILTER[status]) filter.receiptStatus = RECEIPT_STATUS_FILTER[status];

        const [rows, total, statusAgg] = await Promise.all([
            PurchaseEntry.find(filter)
                .select('-dispatches -returns')
                .populate('createdBy', 'name username branch')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            PurchaseEntry.countDocuments(filter),
            PurchaseEntry.aggregate([{ $match: base }, { $group: { _id: '$receiptStatus', n: { $sum: 1 } } }]),
        ]);

        const n = (s) => statusAgg.filter((g) => g._id === s).reduce((a, g) => a + g.n, 0);
        const counts = {
            pending: n('pending') + n(null),
            partially_received: n('partially_received'),
            received: n('received'),
            not_received: n('not_received'),
        };
        counts.open = counts.pending + counts.partially_received;
        counts.all = counts.open + counts.received + counts.not_received;

        res.status(200).json({
            success: true,
            data: rows.map((e) => ({ ...e, receiptStatus: e.receiptStatus || 'pending', quantityOutstanding: W.outstandingOf(e) })),
            counts,
            scope: scopeInfo(req.user),
            pagination: { currentPage: page, totalPages: Math.ceil(total / limit), totalRecords: total },
        });
    } catch (error) {
        fail(res, error, 'Warehouse incoming');
    }
};

// @desc    One incoming purchase with its receipts (stock movements)
// @route   GET /api/warehouse/incoming/:id
exports.getIncomingEntry = async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Purchase entry not found' });
        const entry = await PurchaseEntry.findOne({ _id: req.params.id, ...W.entryBase() })
            .select('-dispatches -returns')
            .populate('createdBy', 'name username branch')
            .lean();
        if (!entry) return res.status(404).json({ success: false, message: 'Purchase entry not found' });
        if (!W.seesAllLocations(req.user) && W.normalizeKey(entry.storageLocation) !== W.userLocationKey(req.user)) {
            return res.status(403).json({ success: false, message: 'This purchase is for another location' });
        }
        const movements = await StockMovement.find({ purchaseEntry: entry._id }).sort({ createdAt: 1 }).lean();
        res.status(200).json({
            success: true,
            data: {
                ...entry,
                receiptStatus: entry.receiptStatus || 'pending',
                quantityOutstanding: W.outstandingOf(entry),
                canAct: W.canActAtLocation(req.user, entry.storageLocation),
                movements,
            },
        });
    } catch (error) {
        fail(res, error, 'Warehouse incoming entry');
    }
};

// Tell the purchase's creator what happened to it
const reportReceipt = async (entry, req, quantity) => {
    const unit = W.displayUnit(entry.unit);
    const of = `${entry.quantityReceived || 0} of ${entry.quantityPurchased} ${unit}`.trim();
    if (entry.receiptStatus === 'not_received') {
        return notifyCreator(entry, 'purchase_not_received', req.user,
            `Not received at ${entry.storageLocation} — ${req.user.name}${entry.receiptNote ? `: ${entry.receiptNote}` : ''}`);
    }
    if (entry.receiptStatus === 'partially_received') {
        return notifyCreator(entry, 'purchase_partially_received', req.user,
            `${quantity} ${unit} received by ${req.user.name} (${of} so far)`);
    }
    const short = entry.shortQuantity ? ` · ${entry.shortQuantity} ${unit} short: ${entry.discrepancyNote || ''}` : '';
    return notifyCreator(entry, 'purchase_received', req.user, `Received ${of} by ${req.user.name}${short}`);
};

// @desc    Confirm (part of) a delivery — adds the confirmed quantity to stock
// @route   POST /api/warehouse/incoming/:id/receive
exports.receive = async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Purchase entry not found' });
        const { quantity, receivedDate, note, closeShort, discrepancyNote, requestId } = req.body;
        const result = await W.receivePurchase({
            entryId: req.params.id, user: req.user, quantity, receivedDate, note,
            closeShort: closeShort === true || closeShort === 'true', discrepancyNote, requestId,
        });
        await reportReceipt(result.entry, req, W.roundQty(quantity || 0));
        res.status(200).json({ success: true, message: 'Receipt recorded', data: result });
    } catch (error) {
        fail(res, error, 'Warehouse receive');
    }
};

// @desc    Mark a delivery Not Received (nothing arrived)
// @route   POST /api/warehouse/incoming/:id/not-received
exports.notReceived = async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Purchase entry not found' });
        const result = await W.markNotReceived({ entryId: req.params.id, user: req.user, note: req.body.note });
        await reportReceipt(result.entry, req, 0);
        res.status(200).json({ success: true, message: 'Marked not received', data: result });
    } catch (error) {
        fail(res, error, 'Warehouse not received');
    }
};

// @desc    Stock by material and location
// @route   GET /api/warehouse/stock?location&search&filter=in_stock|low|out
exports.getStock = async (req, res) => {
    try {
        const { search, filter: which } = req.query;
        const { page, limit, skip } = pageParams(req.query, 200);
        const filter = { ...locationFilter(req) };
        if (search && String(search).trim()) {
            const rx = new RegExp(escapeRegex(String(search).trim()), 'i');
            filter.$or = [{ itemName: rx }, { locationName: rx }];
        }
        if (which === 'in_stock') filter.quantity = { $gt: 0 };
        else if (which === 'low') filter.quantity = { $gt: 0, $lte: 5 };
        else if (which === 'out') filter.quantity = { $lte: 0 };

        const [rows, total] = await Promise.all([
            StockBalance.find(filter).sort({ locationName: 1, itemName: 1, unit: 1 }).skip(skip).limit(limit).lean(),
            StockBalance.countDocuments(filter),
        ]);
        res.status(200).json({
            success: true,
            data: rows.map((b) => ({ ...b, canAct: W.canActAtLocation(req.user, b.locationName) })),
            scope: scopeInfo(req.user),
            pagination: { currentPage: page, totalPages: Math.ceil(total / limit), totalRecords: total },
        });
    } catch (error) {
        fail(res, error, 'Warehouse stock');
    }
};

// @desc    The movement ledger (also backs the Dispatches and Returns pages)
// @route   GET /api/warehouse/movements?type&location&search&balance&dispatch&purchaseEntry&open&from&to
exports.getMovements = async (req, res) => {
    try {
        const q = req.query;
        const { page, limit, skip } = pageParams(q);
        const filter = { ...locationFilter(req) };
        if (MOVEMENT_TYPES.includes(q.type)) filter.type = q.type;
        ['balance', 'dispatch', 'purchaseEntry'].forEach((f) => {
            if (q[f] && mongoose.isValidObjectId(q[f])) filter[f] = new mongoose.Types.ObjectId(String(q[f]));
        });
        // Dispatches with material still out (something left to return)
        if (q.open === 'true') {
            filter.type = 'dispatch';
            filter.$expr = { $gt: ['$quantity', { $add: [{ $ifNull: ['$returnedQuantity', 0] }, 1e-9] }] };
        }
        if (q.search && String(q.search).trim()) {
            const rx = new RegExp(escapeRegex(String(q.search).trim()), 'i');
            filter.$or = [
                { itemName: rx }, { jobNumber: rx }, { destination: rx }, { locationName: rx },
                { supplier: rx }, { invoiceNumber: rx }, { remarks: rx }, { reason: rx }, { createdByName: rx },
            ];
        }
        const from = q.from ? new Date(q.from) : null;
        const to = q.to ? new Date(q.to) : null;
        if ((from && !isNaN(from)) || (to && !isNaN(to))) {
            filter.movementDate = {};
            if (from && !isNaN(from)) filter.movementDate.$gte = from;
            if (to && !isNaN(to)) { to.setHours(23, 59, 59, 999); filter.movementDate.$lte = to; }
        }

        const [rows, total] = await Promise.all([
            StockMovement.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
            StockMovement.countDocuments(filter),
        ]);
        res.status(200).json({
            success: true,
            data: rows.map((m) => ({
                ...m,
                ...(m.type === 'dispatch' ? { outstanding: round(m.quantity - (m.returnedQuantity || 0)) } : {}),
                canAct: W.canActAtLocation(req.user, m.locationName),
            })),
            scope: scopeInfo(req.user),
            pagination: { currentPage: page, totalPages: Math.ceil(total / limit), totalRecords: total },
        });
    } catch (error) {
        fail(res, error, 'Warehouse movements');
    }
};

// @desc    Dispatch stock from a location
// @route   POST /api/warehouse/dispatches
exports.dispatch = async (req, res) => {
    try {
        const { balanceId, quantity, destination, jobNumber, dispatchDate, remarks, requestId } = req.body;
        const result = await W.dispatchStock({ balanceId, user: req.user, quantity, destination, jobNumber, dispatchDate, remarks, requestId });
        res.status(201).json({ success: true, message: 'Dispatch recorded', data: result });
    } catch (error) {
        fail(res, error, 'Warehouse dispatch');
    }
};

// @desc    Return dispatched stock into a location
// @route   POST /api/warehouse/returns
exports.returnStock = async (req, res) => {
    try {
        const { dispatchId, quantity, location, returnDate, remarks, requestId } = req.body;
        const known = (await listLocations(W.MASTER_DEPARTMENT)).map((l) => l.name);
        const result = await W.returnStock({
            dispatchId, user: req.user, quantity, locationName: location, returnDate, remarks, requestId, knownLocations: known,
        });
        res.status(201).json({ success: true, message: 'Return recorded', data: result });
    } catch (error) {
        fail(res, error, 'Warehouse return');
    }
};

// @desc    Correct a stock line with a recorded reason
// @route   POST /api/warehouse/adjustments
exports.adjust = async (req, res) => {
    try {
        const { balanceId, direction, quantity, reason, requestId } = req.body;
        const result = await W.adjustStock({ balanceId, user: req.user, direction, quantity, reason, requestId });
        res.status(201).json({ success: true, message: 'Stock adjusted', data: result });
    } catch (error) {
        fail(res, error, 'Warehouse adjustment');
    }
};
