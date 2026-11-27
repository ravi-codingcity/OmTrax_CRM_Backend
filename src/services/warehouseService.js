const mongoose = require('mongoose');
const StockBalance = require('../models/StockBalance');
const StockMovement = require('../models/StockMovement');
const PurchaseEntry = require('../models/PurchaseEntry');
const Item = require('../models/Item');
const StorageLocation = require('../models/StorageLocation');
const { UNITS } = require('../constants/purchaseConstants');
const { isAdminLevel, isWarehouseUser, departmentQuery } = require('../utils/department');

// Warehouse domain services: who may act where, and every change to stock.
//
// The database is a single MongoDB server (no replica set), so there are no
// multi-document transactions. Every stock change is therefore built from
// single-document updates whose guard lives in the query ("only if at least n
// is available", "only if this delivery is still open"). A step that fails
// after an earlier one succeeded undoes the earlier one before reporting the
// error, and the movement ledger is the record balances can be rebuilt from
// (scripts/migrateWarehouse.js --verify).

// Purchase entries and the item / storage-location masters belong to the
// Purchase department; the Warehouse reads and acts on those same records.
const MASTER_DEPARTMENT = 'purchase';

// Receipt statuses that still expect material. `null` matches entries saved
// before receipt tracking existed — the app has always shown those as pending.
const OPEN_RECEIPT_STATUSES = ['pending', 'partially_received', null];

// Floating-point slack for quantity comparisons (quantities are kept to 3 dp)
const EPS = 1e-9;

class WarehouseError extends Error {
    constructor(status, message, extra = {}) {
        super(message);
        this.status = status;
        this.extra = extra;
    }
}

// --- Identity --------------------------------------------------------------

// Lower-case, trimmed, single-spaced: "Gurugram " and "gurugram" are one place
const normalizeKey = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

// The same unit is spelt several ways in older records. Only unambiguous
// spellings are folded together; anything else stays its own unit.
const UNIT_ALIASES = {
    meter: 'metre', meters: 'metre', metres: 'metre', mtr: 'metre', mtrs: 'metre', met: 'metre',
    kgs: 'kg', kilogram: 'kg', kilograms: 'kg',
    grams: 'gram', gm: 'gram', gms: 'gram',
    liter: 'litre', liters: 'litre', litres: 'litre',
    pieces: 'piece', pcs: 'piece', pc: 'piece',
    boxes: 'box', rolls: 'roll', packets: 'packet', pairs: 'pair', bundles: 'bundle', sets: 'set', dozens: 'dozen',
};
const unitKey = (u) => {
    const k = normalizeKey(u);
    return UNIT_ALIASES[k] || k;
};
// Display a unit by its standard spelling when it is one of the standard units
const displayUnit = (u) => {
    const k = unitKey(u);
    const std = UNITS.find((x) => unitKey(x) === k);
    return std || String(u ?? '').trim();
};

const roundQty = (n) => Math.round(Number(n) * 1000) / 1000;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Case- and spacing-insensitive exact match for a free-text name field
const nameRegex = (name) => {
    const key = normalizeKey(name);
    return new RegExp(`^\\s*${key.split(' ').map(escapeRegex).join('\\s+')}\\s*$`, 'i');
};

// --- Who may act where -----------------------------------------------------

// A Warehouse user works the storage location named in their `branch` (set in
// User Management). Admin and Director work every location.
const userLocationKey = (user) => normalizeKey(user?.branch);
const seesAllLocations = (user) => isAdminLevel(user);

const canActAtLocation = (user, locationName) => {
    if (!user || !normalizeKey(locationName)) return false;
    if (isAdminLevel(user)) return true;
    if (!isWarehouseUser(user)) return false;
    const mine = userLocationKey(user);
    return !!mine && mine === normalizeKey(locationName);
};

// Mongo fragments limiting a query to the caller's location
const NO_LOCATION = '__no_location_assigned__';
const balanceScope = (user, field = 'locationKey') =>
    (seesAllLocations(user) ? {} : { [field]: userLocationKey(user) || NO_LOCATION });
const entryScope = (user) =>
    (seesAllLocations(user) ? {} : { storageLocation: userLocationKey(user) ? nameRegex(user.branch) : NO_LOCATION });

// Base filter for purchase entries the Warehouse works
const entryBase = () => ({ isActive: true, ...departmentQuery(MASTER_DEPARTMENT) });

// --- Masters ---------------------------------------------------------------

// Find a master record by name (case-insensitive), creating it if missing, so
// Purchase and Warehouse always refer to one record per material / location.
const findOrCreateMaster = async (Model, name, extra, user) => {
    const clean = String(name ?? '').trim();
    if (!clean) return null;
    const existing = await Model.findOne({ ...departmentQuery(MASTER_DEPARTMENT), name: nameRegex(clean) });
    if (existing) return existing;
    try {
        return await Model.create({
            name: clean, department: MASTER_DEPARTMENT, ...extra,
            createdBy: user?.id || user?._id, createdByName: user?.name,
        });
    } catch (err) {
        console.error(`Creating ${Model.modelName} "${clean}" failed:`, err.message);
        return null;
    }
};
const resolveItem = (name, unit, user) => findOrCreateMaster(Item, name, { unit }, user);
const resolveLocation = (name, user) =>
    findOrCreateMaster(StorageLocation, name, { type: /warehouse/i.test(name || '') ? 'Warehouse' : 'Branch' }, user);

// --- Balances --------------------------------------------------------------

const TOTAL_FIELD = {
    receipt: 'totalReceived', dispatch: 'totalDispatched', return: 'totalReturned',
    adjustment_in: 'totalAdjustedIn', adjustment_out: 'totalAdjustedOut',
};

// Add or remove stock in one atomic update. `delta` is signed. A removal only
// matches when enough is available, so the balance can never go below zero.
// Returns { balance, before, after } or null when the guard refused.
// `replay` is for the one-off migration only: it re-applies history exactly as
// it was recorded, so it neither checks availability nor refuses to create.
const changeBalance = async ({ identity, balanceId, delta, totalField, quantity, replay = false }) => {
    const now = new Date();
    const add = (field, by) => ({ $round: [{ $add: [{ $ifNull: [`$${field}`, 0] }, by] }, 6] });
    const set = {
        quantity: add('quantity', delta),
        [totalField]: add(totalField, quantity),
        lastMovementAt: { $literal: now },
        updatedAt: { $literal: now },
        createdAt: { $ifNull: ['$createdAt', { $literal: now }] },
    };
    const options = { returnDocument: 'after' };

    let filter;
    if (balanceId) {
        filter = { _id: new mongoose.Types.ObjectId(String(balanceId)) };
    } else {
        filter = { itemKey: identity.itemKey, locationKey: identity.locationKey, unitKey: identity.unitKey };
        // Fill in names and master links on first use (and links missing on older rows)
        Object.assign(set, {
            itemName: { $ifNull: ['$itemName', { $literal: identity.itemName }] },
            locationName: { $ifNull: ['$locationName', { $literal: identity.locationName }] },
            unit: { $ifNull: ['$unit', { $literal: identity.unit || '' }] },
            ...(identity.item ? { item: { $ifNull: ['$item', { $literal: identity.item }] } } : {}),
            ...(identity.location ? { location: { $ifNull: ['$location', { $literal: identity.location }] } } : {}),
        });
        options.upsert = delta > 0 || replay;
    }
    if (delta < 0 && !replay) filter.quantity = { $gte: -delta - EPS };

    const run = () => StockBalance.collection.findOneAndUpdate(filter, [{ $set: set }], options);
    let doc;
    try {
        doc = await run();
    } catch (err) {
        // Two first-ever receipts of a material raced to create its balance
        if (err.code === 11000) doc = await run();
        else throw err;
    }
    if (!doc) return null;
    const after = doc.quantity;
    return { balance: doc, before: Math.round((after - delta) * 1e6) / 1e6, after };
};

// Undo a balance change after a later step failed. Unguarded on purpose: it
// restores exactly what the failed operation took or added.
const revertBalance = (balanceId, delta, totalField, quantity) =>
    changeBalance({ balanceId, delta: -delta, totalField, quantity: -quantity })
        .catch((err) => console.error('Stock revert failed — run migrateWarehouse --verify:', err.message));

// --- Movements -------------------------------------------------------------

const actorFields = (user) => ({
    createdBy: user.id || user._id, createdByName: user.name, createdByRole: user.role,
});

const requestKey = (kind, requestId) => {
    const id = String(requestId ?? '').trim();
    return /^[A-Za-z0-9_-]{8,64}$/.test(id) ? `${kind}:req:${id}` : null;
};

const alreadyRecorded = async (key) => (key ? StockMovement.exists({ key }) : null);

const DUPLICATE = () => new WarehouseError(409, 'This was already recorded — refresh to see it.');

// Write the ledger row for a balance change that has already been applied.
// If the write fails, the balance change is undone before the error surfaces.
const recordMovement = async (fields, change, revert) => {
    try {
        return await StockMovement.create({
            ...fields,
            balance: change.balance._id,
            balanceBefore: change.before,
            balanceAfter: change.after,
            itemKey: change.balance.itemKey,
            locationKey: change.balance.locationKey,
            unitKey: change.balance.unitKey,
        });
    } catch (err) {
        await revert();
        if (err.code === 11000) throw DUPLICATE();
        throw err;
    }
};

// --- Receipts --------------------------------------------------------------

const outstandingOf = (entry) =>
    Math.max(0, roundQty((entry.quantityPurchased || 0) - (entry.quantityReceived || 0)));

const statusLabel = (s) => ({
    received: 'Received', partially_received: 'Partially Received', not_received: 'Not Received',
}[s] || 'Pending');

// Confirm a delivery against a Purchase Entry.
//  - `quantity` is what physically arrived now (may be part of the order)
//  - `closeShort` ends the delivery: what has not arrived is recorded as a
//    shortfall with `discrepancyNote`, and the entry stops expecting more
// Only the confirmed quantity is added to the entry's location's stock.
const receivePurchase = async ({ entryId, user, quantity, receivedDate, note, closeShort, discrepancyNote, requestId }) => {
    const entry = await PurchaseEntry.findOne({ _id: entryId, ...entryBase() }).lean();
    if (!entry) throw new WarehouseError(404, 'Purchase entry not found');
    if (!normalizeKey(entry.storageLocation)) {
        throw new WarehouseError(400, 'This purchase has no storage location. Ask Purchase to set where it is to be received.');
    }
    if (!canActAtLocation(user, entry.storageLocation)) {
        throw new WarehouseError(403, `Only the Warehouse user for ${entry.storageLocation} can confirm this delivery`);
    }
    if (!OPEN_RECEIPT_STATUSES.includes(entry.receiptStatus ?? null)) {
        throw new WarehouseError(400, `This delivery is already closed (${statusLabel(entry.receiptStatus)})`);
    }

    const qty = roundQty(quantity || 0);
    const outstanding = outstandingOf(entry);
    const already = entry.quantityReceived || 0;
    const noteText = String(note ?? '').trim();
    const shortNote = String(discrepancyNote ?? '').trim();

    if (!Number.isFinite(qty) || qty < 0) throw new WarehouseError(400, 'Enter a valid quantity');
    if (qty === 0 && !closeShort) throw new WarehouseError(400, 'Enter the quantity received');
    if (qty > outstanding + EPS) {
        throw new WarehouseError(400, `Only ${outstanding} ${entry.unit || ''} is still expected on this purchase`.replace(/\s+/g, ' ').trim());
    }
    const completes = qty >= outstanding - EPS;
    if (closeShort && !completes) {
        if (already + qty <= 0) throw new WarehouseError(400, 'Nothing has been received — use Not Received instead');
        if (!shortNote) throw new WarehouseError(400, 'Explain the shortfall before closing the delivery');
    }

    const key = requestKey('receipt', requestId);
    if (await alreadyRecorded(key)) throw DUPLICATE();

    const now = new Date();
    const when = receivedDate ? new Date(receivedDate) : now;
    if (isNaN(when.getTime())) throw new WarehouseError(400, 'Enter a valid received date');
    let movement = null;

    if (qty > 0) {
        const receiptId = new mongoose.Types.ObjectId();
        const movementId = new mongoose.Types.ObjectId();

        // 1. Book the quantity on the entry — only while the delivery is open
        //    and only up to what was purchased
        const booked = await PurchaseEntry.collection.updateOne(
            {
                _id: entry._id, isActive: true,
                receiptStatus: { $in: OPEN_RECEIPT_STATUSES },
                $expr: { $lte: [{ $add: [{ $ifNull: ['$quantityReceived', 0] }, qty] }, { $add: ['$quantityPurchased', EPS] }] },
            },
            {
                $inc: { quantityReceived: qty },
                $push: { receipts: {
                    _id: receiptId, quantity: qty, receivedDate: when, recordedAt: now,
                    byUser: user._id, byName: user.name, note: noteText, movement: movementId,
                } },
                $set: { updatedAt: now },
            }
        );
        if (!booked.modifiedCount) {
            throw new WarehouseError(409, 'This delivery changed while you were working on it. Refresh and try again.');
        }
        const unbook = () => PurchaseEntry.collection.updateOne(
            { _id: entry._id },
            { $inc: { quantityReceived: -qty }, $pull: { receipts: { _id: receiptId } } }
        ).catch((err) => console.error('Receipt revert failed — run migrateWarehouse --verify:', err.message));

        // 2. Add it to the location's stock, 3. record the movement
        const [item, location] = await Promise.all([
            entry.item ? Promise.resolve({ _id: entry.item }) : resolveItem(entry.itemName, entry.unit, user),
            entry.storageLocationRef ? Promise.resolve({ _id: entry.storageLocationRef }) : resolveLocation(entry.storageLocation, user),
        ]);
        const identity = {
            itemKey: normalizeKey(entry.itemName), itemName: String(entry.itemName).trim(), item: item?._id,
            locationKey: normalizeKey(entry.storageLocation), locationName: String(entry.storageLocation).trim(), location: location?._id,
            unitKey: unitKey(entry.unit), unit: displayUnit(entry.unit),
        };
        let change;
        try {
            change = await changeBalance({ identity, delta: qty, totalField: TOTAL_FIELD.receipt, quantity: qty });
        } catch (err) {
            await unbook();
            throw err;
        }
        movement = await recordMovement({
            _id: movementId,
            type: 'receipt', direction: 'in', key: key || `receipt:${entry._id}:${receiptId}`,
            item: identity.item, itemName: identity.itemName, location: identity.location,
            locationName: identity.locationName, unit: identity.unit,
            quantity: qty, movementDate: when,
            purchaseEntry: entry._id, purchaseReceipt: receiptId,
            supplier: entry.supplier, invoiceNumber: entry.invoiceNumber,
            quantityPurchased: entry.quantityPurchased, receivedToDate: roundQty(already + qty),
            remarks: noteText,
            ...actorFields(user),
        }, change, async () => {
            await revertBalance(change.balance._id, qty, TOTAL_FIELD.receipt, qty);
            await unbook();
        });

        // Link the master records on entries that predate them
        const links = {};
        if (!entry.item && item?._id) links.item = item._id;
        if (!entry.storageLocationRef && location?._id) links.storageLocationRef = location._id;
        if (Object.keys(links).length) await PurchaseEntry.updateOne({ _id: entry._id }, { $set: links });
    }

    // 4. Status, audit trail and who confirmed it
    const activity = {
        action: 'received', at: now, byUser: user._id, byName: user.name, byRole: user.role, quantity: qty,
        note: noteText || `Received ${qty} ${displayUnit(entry.unit)}`.trim(),
    };
    const who = { receivedBy: user._id, receivedByName: user.name, receivedAt: now, receiptNote: noteText };

    const full = await PurchaseEntry.collection.updateOne(
        {
            _id: entry._id, receiptStatus: { $in: OPEN_RECEIPT_STATUSES },
            $expr: { $gte: [{ $ifNull: ['$quantityReceived', 0] }, { $subtract: ['$quantityPurchased', EPS] }] },
        },
        { $set: { receiptStatus: 'received', ...who }, $push: { activity } }
    );
    if (!full.modifiedCount) {
        if (closeShort) {
            // Close the delivery at whatever has been received by now
            const fresh = await PurchaseEntry.findById(entry._id).select('quantityPurchased quantityReceived receiptStatus').lean();
            const short = outstandingOf(fresh);
            await PurchaseEntry.collection.updateOne(
                { _id: entry._id, receiptStatus: { $in: OPEN_RECEIPT_STATUSES } },
                {
                    $set: { receiptStatus: 'received', shortQuantity: short, discrepancyNote: shortNote, ...who },
                    $push: { activity: { $each: [
                        ...(qty > 0 ? [activity] : []),
                        {
                            action: 'receipt_closed', at: now, byUser: user._id, byName: user.name, byRole: user.role,
                            quantity: short, note: `Closed short by ${short} ${displayUnit(entry.unit)} — ${shortNote}`,
                        },
                    ] } },
                }
            );
            if (movement) await StockMovement.updateOne({ _id: movement._id }, { $set: { shortQuantity: short } });
        } else {
            await PurchaseEntry.collection.updateOne(
                { _id: entry._id },
                { $set: who, $push: { activity: { ...activity, action: 'partially_received' } } }
            );
            await PurchaseEntry.collection.updateOne(
                { _id: entry._id, receiptStatus: { $in: ['pending', null] }, quantityReceived: { $gt: 0 } },
                { $set: { receiptStatus: 'partially_received' } }
            );
        }
    }

    const updated = await PurchaseEntry.findById(entry._id).lean();
    return { entry: updated, movement };
};

// Nothing arrived. Only possible while nothing has been received; once part of
// a delivery is in, the rest is closed short instead.
const markNotReceived = async ({ entryId, user, note }) => {
    const entry = await PurchaseEntry.findOne({ _id: entryId, ...entryBase() }).lean();
    if (!entry) throw new WarehouseError(404, 'Purchase entry not found');
    if (!canActAtLocation(user, entry.storageLocation)) {
        throw new WarehouseError(403, `Only the Warehouse user for ${entry.storageLocation || 'this location'} can update this delivery`);
    }
    const text = String(note ?? '').trim();
    const now = new Date();
    const res = await PurchaseEntry.collection.updateOne(
        {
            _id: entry._id, isActive: true,
            receiptStatus: { $in: ['pending', null] },
            $or: [{ quantityReceived: { $exists: false } }, { quantityReceived: { $lte: 0 } }],
        },
        {
            $set: {
                receiptStatus: 'not_received', receivedBy: user._id, receivedByName: user.name,
                receivedAt: now, receiptNote: text, updatedAt: now,
            },
            $push: { activity: {
                action: 'not_received', at: now, byUser: user._id, byName: user.name, byRole: user.role,
                note: text || 'Marked not received',
            } },
        }
    );
    if (!res.modifiedCount) {
        const fresh = await PurchaseEntry.findById(entry._id).select('receiptStatus quantityReceived').lean();
        if ((fresh?.quantityReceived || 0) > 0) {
            throw new WarehouseError(400, 'Part of this delivery was already received — close it short instead');
        }
        throw new WarehouseError(400, `This delivery is already closed (${statusLabel(fresh?.receiptStatus)})`);
    }
    return { entry: await PurchaseEntry.findById(entry._id).lean() };
};

// --- Dispatch, return, adjustment -----------------------------------------

const loadBalance = async (balanceId) => {
    if (!mongoose.isValidObjectId(balanceId)) throw new WarehouseError(400, 'Choose the stock to use');
    const balance = await StockBalance.findById(balanceId).lean();
    if (!balance) throw new WarehouseError(404, 'Stock line not found');
    return balance;
};

const positiveQty = (quantity) => {
    const qty = roundQty(quantity);
    if (!Number.isFinite(qty) || qty <= 0) throw new WarehouseError(400, 'Quantity must be greater than 0');
    return qty;
};

const insufficient = async (balanceId, qty, unit) => {
    const now = await StockBalance.findById(balanceId).select('quantity').lean();
    return new WarehouseError(400, `Only ${now?.quantity ?? 0} ${unit || ''} available — cannot take ${qty}`.replace(/\s+/g, ' ').trim());
};

const parseDate = (value, label) => {
    if (!value) return new Date();
    const d = new Date(value);
    if (isNaN(d.getTime())) throw new WarehouseError(400, `Enter a valid ${label}`);
    return d;
};

// Send stock out of a location against a Job Number
const dispatchStock = async ({ balanceId, user, quantity, destination, jobNumber, dispatchDate, remarks, requestId }) => {
    const balance = await loadBalance(balanceId);
    if (!canActAtLocation(user, balance.locationName)) {
        throw new WarehouseError(403, `Only the Warehouse user for ${balance.locationName} can dispatch from it`);
    }
    const qty = positiveQty(quantity);
    const job = String(jobNumber ?? '').trim();
    const dest = String(destination ?? '').trim();
    if (!job) throw new WarehouseError(400, 'Job Number is required');
    if (!dest) throw new WarehouseError(400, 'Destination is required');
    const when = parseDate(dispatchDate, 'dispatch date');

    const key = requestKey('dispatch', requestId);
    if (await alreadyRecorded(key)) throw DUPLICATE();

    const change = await changeBalance({ balanceId: balance._id, delta: -qty, totalField: TOTAL_FIELD.dispatch, quantity: qty });
    if (!change) throw await insufficient(balance._id, qty, balance.unit);

    const movementId = new mongoose.Types.ObjectId();
    const movement = await recordMovement({
        _id: movementId,
        type: 'dispatch', direction: 'out', key: key || `dispatch:${movementId}`,
        item: balance.item, itemName: balance.itemName, location: balance.location,
        locationName: balance.locationName, unit: balance.unit,
        quantity: qty, movementDate: when,
        jobNumber: job, destination: dest, returnedQuantity: 0,
        remarks: String(remarks ?? '').trim(),
        ...actorFields(user),
    }, change, () => revertBalance(balance._id, -qty, TOTAL_FIELD.dispatch, qty));

    return { movement, balance: change.balance };
};

// Bring dispatched material back into stock. Linked to its dispatch, and never
// more than what is still out on that dispatch.
const returnStock = async ({ dispatchId, user, quantity, locationName, returnDate, remarks, requestId, knownLocations = [] }) => {
    if (!mongoose.isValidObjectId(dispatchId)) throw new WarehouseError(400, 'Choose the dispatch being returned');
    const dispatch = await StockMovement.findOne({ _id: dispatchId, type: 'dispatch' }).lean();
    if (!dispatch) throw new WarehouseError(404, 'Dispatch not found');
    if (!canActAtLocation(user, dispatch.locationName)) {
        throw new WarehouseError(403, `Only the Warehouse user for ${dispatch.locationName} can record returns of its dispatches`);
    }

    // Warehouse users return into their own location; Admin / Director may
    // choose any location in the storage-location master.
    let target = dispatch.locationName;
    if (seesAllLocations(user) && normalizeKey(locationName) && normalizeKey(locationName) !== dispatch.locationKey) {
        const match = knownLocations.find((l) => normalizeKey(l) === normalizeKey(locationName));
        if (!match) throw new WarehouseError(400, 'Choose a location from the storage location list');
        target = match;
    }

    const qty = positiveQty(quantity);
    const out = roundQty(dispatch.quantity - (dispatch.returnedQuantity || 0));
    if (qty > out + EPS) throw new WarehouseError(400, `Only ${out} ${dispatch.unit || ''} of this dispatch is still out`.replace(/\s+/g, ' ').trim());
    const when = parseDate(returnDate, 'return date');

    const key = requestKey('return', requestId);
    if (await alreadyRecorded(key)) throw DUPLICATE();

    // 1. Count it against the dispatch — guarded so the total returned can
    //    never exceed what was dispatched, however many returns race
    const counted = await StockMovement.collection.updateOne(
        {
            _id: dispatch._id, type: 'dispatch',
            $expr: { $lte: [{ $add: [{ $ifNull: ['$returnedQuantity', 0] }, qty] }, { $add: ['$quantity', EPS] }] },
        },
        [{ $set: { returnedQuantity: { $round: [{ $add: [{ $ifNull: ['$returnedQuantity', 0] }, qty] }, 6] }, updatedAt: { $literal: new Date() } } }]
    );
    if (!counted.modifiedCount) {
        const fresh = await StockMovement.findById(dispatch._id).select('quantity returnedQuantity').lean();
        const left = roundQty(fresh.quantity - (fresh.returnedQuantity || 0));
        throw new WarehouseError(400, `Only ${left} ${dispatch.unit || ''} of this dispatch is still out`.replace(/\s+/g, ' ').trim());
    }
    const uncount = () => StockMovement.collection.updateOne(
        { _id: dispatch._id },
        [{ $set: { returnedQuantity: { $round: [{ $subtract: ['$returnedQuantity', qty] }, 6] } } }]
    ).catch((err) => console.error('Return revert failed — run migrateWarehouse --verify:', err.message));

    // 2. Add it to the receiving location's stock, 3. record the movement
    const sameLocation = normalizeKey(target) === dispatch.locationKey;
    const location = sameLocation ? (dispatch.location ? { _id: dispatch.location } : null) : await resolveLocation(target, user);
    const identity = {
        itemKey: dispatch.itemKey, itemName: dispatch.itemName, item: dispatch.item,
        locationKey: normalizeKey(target), locationName: target, location: location?._id,
        unitKey: dispatch.unitKey, unit: dispatch.unit,
    };
    let change;
    try {
        change = await changeBalance({ identity, delta: qty, totalField: TOTAL_FIELD.return, quantity: qty });
    } catch (err) {
        await uncount();
        throw err;
    }
    const movementId = new mongoose.Types.ObjectId();
    const movement = await recordMovement({
        _id: movementId,
        type: 'return', direction: 'in', key: key || `return:${movementId}`,
        item: identity.item, itemName: identity.itemName, location: identity.location,
        locationName: identity.locationName, unit: identity.unit,
        quantity: qty, movementDate: when,
        dispatch: dispatch._id, jobNumber: dispatch.jobNumber, sourceLocationName: dispatch.destination,
        remarks: String(remarks ?? '').trim(),
        ...actorFields(user),
    }, change, async () => {
        await revertBalance(change.balance._id, qty, TOTAL_FIELD.return, qty);
        await uncount();
    });

    return { movement, balance: change.balance };
};

// Correct a stock line (count difference, damage, data-entry mistake). Never
// edits history: the correction is its own movement with a required reason.
const adjustStock = async ({ balanceId, user, direction, quantity, reason, requestId }) => {
    const balance = await loadBalance(balanceId);
    if (!canActAtLocation(user, balance.locationName)) {
        throw new WarehouseError(403, `Only the Warehouse user for ${balance.locationName} can adjust its stock`);
    }
    if (!['in', 'out'].includes(direction)) throw new WarehouseError(400, 'Choose whether stock is added or removed');
    const qty = positiveQty(quantity);
    const why = String(reason ?? '').trim();
    if (!why) throw new WarehouseError(400, 'A reason is required for every adjustment');

    const key = requestKey('adjustment', requestId);
    if (await alreadyRecorded(key)) throw DUPLICATE();

    const delta = direction === 'in' ? qty : -qty;
    const totalField = direction === 'in' ? TOTAL_FIELD.adjustment_in : TOTAL_FIELD.adjustment_out;
    const change = await changeBalance({ balanceId: balance._id, delta, totalField, quantity: qty });
    if (!change) throw await insufficient(balance._id, qty, balance.unit);

    const movementId = new mongoose.Types.ObjectId();
    const movement = await recordMovement({
        _id: movementId,
        type: 'adjustment', direction, key: key || `adjustment:${movementId}`,
        item: balance.item, itemName: balance.itemName, location: balance.location,
        locationName: balance.locationName, unit: balance.unit,
        quantity: qty, movementDate: new Date(), reason: why,
        ...actorFields(user),
    }, change, () => revertBalance(balance._id, delta, totalField, qty));

    return { movement, balance: change.balance };
};

module.exports = {
    MASTER_DEPARTMENT,
    OPEN_RECEIPT_STATUSES,
    WarehouseError,
    normalizeKey,
    unitKey,
    displayUnit,
    roundQty,
    nameRegex,
    userLocationKey,
    seesAllLocations,
    canActAtLocation,
    balanceScope,
    entryScope,
    entryBase,
    resolveItem,
    resolveLocation,
    changeBalance,
    outstandingOf,
    receivePurchase,
    markNotReceived,
    dispatchStock,
    returnStock,
    adjustStock,
    TOTAL_FIELD,
};
