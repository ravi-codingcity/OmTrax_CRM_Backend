const PurchaseEntry = require('../models/PurchaseEntry');
const Supplier = require('../models/Supplier');
const { validationResult } = require('express-validator');
const { resolveDepartment, departmentQuery } = require('../utils/department');
const {
    canModifyEntry, isLocationManager, STOCK_FIELDS, warehouseHasActed, computeAmounts
} = require('../services/purchaseService');
const { resolveItem, resolveLocation, normalizeKey } = require('../services/warehouseService');
const { notifyIncoming } = require('../services/purchaseNotifications');

// Purchase records purchases. Stock — receiving, dispatch, returns and
// inventory — belongs to the Warehouse Department (warehouseController). A
// saved purchase entry is the Warehouse's incoming-stock record: the same
// document, never a copy.

// 403 helper — only the record's creator (or a CRM Admin) may edit procurement details.
const denyIfNotOwner = (entry, req, res) => {
    if (canModifyEntry(entry, req.user)) return false;
    res.status(403).json({
        success: false,
        message: 'You can only modify purchase records that you created'
    });
    return true;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Append one line to the material's audit trail.
const logActivity = (entry, action, req, extra = {}) => {
    entry.activity = entry.activity || [];
    entry.activity.push({
        action,
        at: new Date(),
        byUser: req.user.id,
        byName: req.user.name,
        byRole: req.user.role,
        ...extra
    });
};

// Location-based visibility: an account still holding a location role inside
// Purchase sees only its own location's entries (unchanged from before).
const locationScopeFilter = (req) => {
    if (isLocationManager(req.user)) {
        const branch = (req.user.branch || '__none__').trim();
        return { storageLocation: new RegExp(`^${escapeRegex(branch)}$`, 'i') };
    }
    return {};
};

// Keep the supplier master up to date for autocomplete.
const ensureSupplier = async (name, department, user) => {
    if (!name || !name.trim()) return;
    try {
        const existing = await Supplier.findOne({
            ...departmentQuery(department),
            name: new RegExp(`^${escapeRegex(name.trim())}$`, 'i')
        });
        if (!existing) {
            await Supplier.create({ name: name.trim(), department, createdBy: user.id, createdByName: user.name });
        }
    } catch (err) {
        console.error('ensureSupplier failed:', err.message);
    }
};

// @desc    Create a purchase entry
// @route   POST /api/purchase/entries
// @access  Private (purchase / admin)
exports.createEntry = async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ success: false, errors: errors.array() });
        }

        const department = resolveDepartment(req);
        const {
            itemName, storageLocation, supplier, purchaseDate, quantityPurchased,
            unit, unitPrice, gstRate, totalAmount, invoiceNumber, remarks
        } = req.body;

        const qty = Number(quantityPurchased) || 0;
        const amounts = computeAmounts({ quantityPurchased: qty, unitPrice, gstRate, totalAmount });

        // The same Item and Storage Location master records the Warehouse uses
        const [item, location] = await Promise.all([
            resolveItem(itemName, unit, req.user),
            resolveLocation(storageLocation, req.user),
        ]);

        const entry = new PurchaseEntry({
            itemName,
            item: item?._id,
            storageLocation,
            storageLocationRef: location?._id,
            supplier,
            purchaseDate: purchaseDate || new Date(),
            quantityPurchased: qty,
            unit,
            unitPrice: Number(unitPrice) || 0,
            ...amounts,
            invoiceNumber,
            remarks,
            department,
            receiptStatus: 'pending',
            quantityReceived: 0,
            createdBy: req.user.id,
            createdByName: req.user.name,
            createdByUsername: req.user.username,
            createdByBranch: req.user.branch
        });
        logActivity(entry, 'purchased', req, { quantity: qty, note: `Purchased ${qty} ${unit || ''}`.trim() });
        await entry.save();

        await ensureSupplier(supplier, department, req.user);

        // The entry is now incoming stock for its location in the Warehouse
        await notifyIncoming(entry, req.user);

        res.status(201).json({ success: true, message: 'Purchase entry created successfully', data: entry });
    } catch (error) {
        console.error('Create purchase entry error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    List purchase entries (department-scoped, with search & pagination)
// @route   GET /api/purchase/entries
// @access  Private (purchase / admin)
exports.getEntries = async (req, res) => {
    try {
        const { search, storageLocation, page = 1, limit = 1000 } = req.query;
        const filter = { isActive: true, ...departmentQuery(resolveDepartment(req)), ...locationScopeFilter(req) };
        if (storageLocation && !isLocationManager(req.user)) filter.storageLocation = storageLocation;
        if (search) {
            filter.$or = [
                { itemName: { $regex: search, $options: 'i' } },
                { supplier: { $regex: search, $options: 'i' } },
                { invoiceNumber: { $regex: search, $options: 'i' } },
                { storageLocation: { $regex: search, $options: 'i' } }
            ];
        }

        const pageNum = parseInt(page, 10);
        const limitNum = parseInt(limit, 10);

        const [entries, total] = await Promise.all([
            PurchaseEntry.find(filter)
                .populate('createdBy', 'name username branch')
                .sort({ createdAt: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum),
            PurchaseEntry.countDocuments(filter)
        ]);

        res.status(200).json({
            success: true,
            data: entries,
            pagination: { currentPage: pageNum, totalPages: Math.ceil(total / limitNum), totalRecords: total }
        });
    } catch (error) {
        console.error('Get purchase entries error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Get one purchase entry
// @route   GET /api/purchase/entries/:id
// @access  Private (purchase / admin)
exports.getEntry = async (req, res) => {
    try {
        const entry = await PurchaseEntry.findById(req.params.id)
            .populate('createdBy', 'name username branch')
            .populate('receivedBy', 'name username');
        if (!entry) return res.status(404).json({ success: false, message: 'Purchase entry not found' });

        if (isLocationManager(req.user) &&
            (req.user.branch || '').trim().toLowerCase() !== (entry.storageLocation || '').trim().toLowerCase()) {
            return res.status(403).json({ success: false, message: 'Access denied for this location' });
        }

        res.status(200).json({ success: true, data: entry });
    } catch (error) {
        console.error('Get purchase entry error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

const FIELD_LABELS = {
    itemName: 'Item', storageLocation: 'Storage location', supplier: 'Supplier', purchaseDate: 'Purchase date',
    quantityPurchased: 'Quantity', unit: 'Unit', unitPrice: 'Unit price', gstRate: 'GST %',
    totalAmount: 'Total amount', invoiceNumber: 'Invoice no.', remarks: 'Remarks',
};
const NUMERIC = ['quantityPurchased', 'unitPrice', 'gstRate', 'totalAmount'];

// Has a submitted value actually changed the stored one?
const differs = (field, before, after) => {
    if (NUMERIC.includes(field)) {
        const empty = (v) => v === undefined || v === null || v === '';
        if (empty(before) && empty(after)) return false;
        return Number(before) !== Number(after);
    }
    if (field === 'purchaseDate') {
        const day = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '');
        return day(before) !== day(after);
    }
    if (field === 'itemName' || field === 'storageLocation' || field === 'unit') {
        return normalizeKey(before) !== normalizeKey(after);
    }
    return String(before ?? '').trim() !== String(after ?? '').trim();
};

// @desc    Update procurement details of a purchase entry
// @route   PUT /api/purchase/entries/:id
// @access  Private (purchase / admin)
exports.updateEntry = async (req, res) => {
    try {
        const entry = await PurchaseEntry.findById(req.params.id);
        if (!entry || !entry.isActive) return res.status(404).json({ success: false, message: 'Purchase entry not found' });
        if (denyIfNotOwner(entry, req, res)) return;

        const editable = ['itemName', 'storageLocation', 'supplier', 'purchaseDate', 'quantityPurchased', 'unit', 'unitPrice', 'gstRate', 'totalAmount', 'invoiceNumber', 'remarks'];
        const changed = editable.filter((f) => req.body[f] !== undefined && differs(f, entry[f], req.body[f]));

        // What the Warehouse has received can no longer change shape
        const blocked = warehouseHasActed(entry) ? changed.filter((f) => STOCK_FIELDS.includes(f)) : [];
        if (blocked.length) {
            return res.status(400).json({
                success: false,
                message: `The Warehouse has already acted on this purchase, so ${blocked.map((f) => FIELD_LABELS[f].toLowerCase()).join(', ')} can no longer be changed.`
            });
        }
        if (changed.includes('storageLocation') && !String(req.body.storageLocation || '').trim()) {
            return res.status(400).json({ success: false, message: 'Storage location is required' });
        }
        if (changed.includes('quantityPurchased') && !(Number(req.body.quantityPurchased) >= 0)) {
            return res.status(400).json({ success: false, message: 'Quantity must be a positive number' });
        }
        if (changed.includes('gstRate') && req.body.gstRate !== '' && req.body.gstRate !== null &&
            !(Number(req.body.gstRate) >= 0 && Number(req.body.gstRate) <= 100)) {
            return res.status(400).json({ success: false, message: 'GST % must be between 0 and 100' });
        }
        if (!changed.length) {
            return res.status(200).json({ success: true, message: 'No changes', data: entry });
        }

        const movedLocation = changed.includes('storageLocation');
        const before = changed.map((f) => `${FIELD_LABELS[f]}`);
        changed.forEach((f) => {
            if (f === 'gstRate' && (req.body.gstRate === '' || req.body.gstRate === null)) entry.gstRate = undefined;
            else entry[f] = req.body[f];
        });

        // Recompute GST and total from the stored values unless a total was typed
        if (['quantityPurchased', 'unitPrice', 'gstRate', 'totalAmount'].some((f) => changed.includes(f))) {
            const amounts = computeAmounts({
                quantityPurchased: entry.quantityPurchased,
                unitPrice: entry.unitPrice,
                gstRate: entry.gstRate,
                totalAmount: changed.includes('totalAmount') ? req.body.totalAmount : undefined,
            });
            entry.gstAmount = amounts.gstAmount;
            entry.totalAmount = amounts.totalAmount;
        }

        // Keep the master links pointing at the right records
        if (changed.includes('itemName')) entry.item = (await resolveItem(entry.itemName, entry.unit, req.user))?._id;
        if (movedLocation) entry.storageLocationRef = (await resolveLocation(entry.storageLocation, req.user))?._id;

        logActivity(entry, 'updated', req, { note: `Changed: ${before.join(', ')}` });
        await entry.save();

        // Still incoming: the new location's Warehouse needs to know it is coming
        if (movedLocation) await notifyIncoming(entry, req.user);

        res.status(200).json({ success: true, message: 'Purchase entry updated successfully', data: entry });
    } catch (error) {
        console.error('Update purchase entry error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Soft-delete a purchase entry (Admin only)
// @route   DELETE /api/purchase/entries/:id
// @access  Private/Admin
exports.deleteEntry = async (req, res) => {
    try {
        const entry = await PurchaseEntry.findById(req.params.id);
        if (!entry) return res.status(404).json({ success: false, message: 'Purchase entry not found' });
        // Stock that came from this purchase is in the Warehouse; deleting the
        // record would leave that stock without its source.
        if (warehouseHasActed(entry) && entry.receiptStatus !== 'not_received') {
            return res.status(400).json({
                success: false,
                message: 'The Warehouse has received stock against this purchase, so it cannot be deleted. Correct the stock with a Warehouse adjustment instead.'
            });
        }
        entry.isActive = false;
        await entry.save();
        res.status(200).json({ success: true, message: 'Purchase entry deleted successfully' });
    } catch (error) {
        console.error('Delete purchase entry error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Purchase dashboard statistics (purchases only — stock is in the Warehouse)
// @route   GET /api/purchase/stats
// @access  Private (purchase / admin)
exports.getStats = async (req, res) => {
    try {
        const scoped = { isActive: true, ...departmentQuery(resolveDepartment(req)), ...locationScopeFilter(req) };
        const entries = await PurchaseEntry.find(scoped)
            .select('itemName supplier quantityPurchased totalAmount gstAmount receiptStatus')
            .lean();

        const items = {};
        const suppliers = new Set();
        const receipt = { awaiting: 0, partiallyReceived: 0, received: 0, notReceived: 0 };
        let purchaseValue = 0;
        let purchasedQty = 0;
        let gstAmount = 0;
        entries.forEach((e) => {
            purchaseValue += e.totalAmount || 0;
            purchasedQty += e.quantityPurchased || 0;
            gstAmount += e.gstAmount || 0;
            if (e.supplier && e.supplier.trim()) suppliers.add(normalizeKey(e.supplier));
            const key = normalizeKey(e.itemName) || 'unknown';
            if (!items[key]) items[key] = { itemName: (e.itemName || 'Unknown').trim(), amount: 0, quantity: 0, entries: 0 };
            items[key].amount += e.totalAmount || 0;
            items[key].quantity += e.quantityPurchased || 0;
            items[key].entries += 1;
            if (e.receiptStatus === 'received') receipt.received += 1;
            else if (e.receiptStatus === 'partially_received') receipt.partiallyReceived += 1;
            else if (e.receiptStatus === 'not_received') receipt.notReceived += 1;
            else receipt.awaiting += 1; // pending, or recorded before receipt tracking
        });

        res.status(200).json({
            success: true,
            data: {
                totalEntries: entries.length,
                totalItems: Object.keys(items).length,
                totalSuppliers: suppliers.size,
                purchaseValue: Math.round(purchaseValue * 100) / 100,
                purchasedQty,
                gstAmount: Math.round(gstAmount * 100) / 100,
                receipt,
                topItems: Object.values(items).sort((a, b) => b.amount - a.amount).slice(0, 6)
            }
        });
    } catch (error) {
        console.error('Get purchase stats error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};
