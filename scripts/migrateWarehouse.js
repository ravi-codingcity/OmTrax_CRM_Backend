/**
 * One-off migration: bring stock recorded in Purchase into the Warehouse.
 *
 * Before the Warehouse Department, stock lived on each purchase entry
 * (received quantity, dispatches[], returns[], availableStock). The Warehouse
 * keeps stock as balances per material, location and unit, changed only by
 * ledger movements. This script replays the old records into that ledger:
 *
 *   - every active, received purchase  -> a receipt movement for its quantity
 *   - each of its dispatches            -> a dispatch movement (Job No., destination kept)
 *   - each of its returns               -> a return movement, linked to the dispatch(es)
 *                                          it came back from (oldest first)
 *
 * so each location's stock equals what the old records showed. It also:
 *
 *   - marks received purchases with quantityReceived (and a receipt row),
 *   - treats an entry with no receipt status but with dispatches as received
 *     (it predates receipt tracking — it was clearly in stock),
 *   - sets "pending" on entries with no receipt status and no movements (the
 *     app has always shown those as awaiting receipt),
 *   - links entries to their Item and Storage Location master records.
 *
 * Nothing is deleted. The old dispatches/returns arrays stay on each entry as
 * history. Deleted (inactive) entries are left alone — they never counted.
 * Every movement has a fixed key, so running it twice changes nothing more.
 *
 *   node scripts/migrateWarehouse.js            # dry run: report only, writes nothing
 *   node scripts/migrateWarehouse.js --apply    # back up affected entries, then migrate
 *   node scripts/migrateWarehouse.js --verify   # check balances against the ledger
 *   node scripts/migrateWarehouse.js --verify --repair
 *                                               # also rebuild any balance that disagrees
 */
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');
const VERIFY = process.argv.includes('--verify');
const REPAIR = process.argv.includes('--repair');

// Read-only runs must not build indexes or create collections
if (!APPLY && !REPAIR) {
    mongoose.set('autoIndex', false);
    mongoose.set('autoCreate', false);
}

const PurchaseEntry = require('../src/models/PurchaseEntry');
const StockBalance = require('../src/models/StockBalance');
const StockMovement = require('../src/models/StockMovement');
const User = require('../src/models/User');
const W = require('../src/services/warehouseService');

const MIGRATION_USER = { _id: null, name: 'Migration', role: 'system' };
const fmt = (n) => Math.round(n * 1000) / 1000;

// The old record's history as dated events, oldest first
const eventsFor = (e) => {
    const receivedAt = e.receivedAt || (e.dispatches || [])[0]?.dispatchDate || e.createdAt;
    const events = [{ kind: 'receipt', at: new Date(receivedAt), qty: e.quantityPurchased || 0 }];
    (e.dispatches || []).forEach((d, i) => events.push({
        kind: 'dispatch', at: new Date(d.dispatchDate || d.createdAt || e.createdAt), seq: i, row: d,
        qty: d.quantity || 0, id: String(d._id || `${e._id}:${i}`),
    }));
    (e.returns || []).forEach((r, i) => events.push({
        kind: 'return', at: new Date(r.returnDate || r.createdAt || e.createdAt), seq: i, row: r,
        qty: r.quantity || 0, id: String(r._id || `${e._id}:${i}`),
    }));
    const order = { receipt: 0, dispatch: 1, return: 2 };
    return events.sort((a, b) => (a.at - b.at) || (order[a.kind] - order[b.kind]) || ((a.seq || 0) - (b.seq || 0)));
};

// Split each return across the dispatches it can belong to, oldest first
const allocateReturns = (events) => {
    const dispatched = [];
    events.forEach((ev) => {
        if (ev.kind === 'dispatch') { if (ev.left === undefined) ev.left = ev.qty; dispatched.push(ev); }
        if (ev.kind !== 'return') return;
        let need = ev.qty;
        ev.parts = [];
        // Dispatches made before the return first, then any other with room
        const candidates = [...dispatched, ...events.filter((x) => x.kind === 'dispatch' && !dispatched.includes(x))];
        for (const d of candidates) {
            if (need <= 0) break;
            if (d.left === undefined) d.left = d.qty;
            const take = Math.min(d.left, need);
            if (take > 0) { ev.parts.push({ dispatch: d, qty: take }); d.left -= take; need -= take; }
        }
        if (need > 1e-9) ev.unlinked = need; // more returned than dispatched — kept, but unlinked
    });
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI, APPLY || REPAIR ? {} : { autoIndex: false, autoCreate: false });
    const db = mongoose.connection.db;
    console.log(`Database: ${db.databaseName}  (${APPLY ? 'APPLY' : VERIFY ? 'VERIFY' : 'dry run'})\n`);

    if (VERIFY) return verify();

    const active = await PurchaseEntry.find({ isActive: true, department: W.MASTER_DEPARTMENT }).lean();
    const legacyReceived = active.filter((e) => e.receiptStatus === 'received' && e.quantityReceived === undefined);
    const legacyImplicit = active.filter((e) => !e.receiptStatus && ((e.dispatches || []).length || (e.returns || []).length));
    const legacyPending = active.filter((e) => !e.receiptStatus && !(e.dispatches || []).length && !(e.returns || []).length);
    const toStock = [...legacyReceived, ...legacyImplicit].sort((a, b) => a.createdAt - b.createdAt);
    const unlinked = active.filter((e) => !e.item || (!e.storageLocationRef && W.normalizeKey(e.storageLocation)));

    console.log(`Active purchase entries          : ${active.length}`);
    console.log(`Received, to bring into stock    : ${legacyReceived.length}`);
    console.log(`No status but dispatched (-> received, into stock): ${legacyImplicit.length}`);
    console.log(`No status, nothing moved (-> pending)              : ${legacyPending.length}`);
    console.log(`Entries to link to Item / Location masters        : ${unlinked.length}`);

    // Expected stock per material, location and unit after migration
    const expected = new Map();
    let movementCount = 0;
    const plans = toStock.map((e) => {
        const events = eventsFor(e);
        allocateReturns(events);
        const k = `${W.normalizeKey(e.storageLocation)}|${W.normalizeKey(e.itemName)}|${W.unitKey(e.unit)}`;
        const row = expected.get(k) || { location: e.storageLocation, item: e.itemName, unit: W.displayUnit(e.unit), qty: 0 };
        events.forEach((ev) => {
            row.qty += ev.kind === 'dispatch' ? -ev.qty : ev.qty;
            movementCount += ev.kind === 'return' ? Math.max(1, ev.parts.length + (ev.unlinked ? 1 : 0)) : 1;
        });
        expected.set(k, row);
        return { entry: e, events };
    });
    console.log(`Ledger movements to write        : ${movementCount}\n`);
    console.log('Stock after migration (location · material · quantity):');
    [...expected.values()].sort((a, b) => `${a.location}${a.item}`.localeCompare(`${b.location}${b.item}`))
        .forEach((r) => console.log(`   ${String(r.location || '(none)').padEnd(14)} ${r.item} — ${fmt(r.qty)} ${r.unit}`));
    plans.forEach(({ entry, events }) => events.filter((ev) => ev.unlinked).forEach((ev) =>
        console.log(`   ! ${String(entry._id).slice(-6)}: ${ev.unlinked} returned beyond what was dispatched — kept as an unlinked return`)));
    const missingLocation = toStock.filter((e) => !W.normalizeKey(e.storageLocation));
    if (missingLocation.length) {
        console.log(`\n   ! ${missingLocation.length} received entr${missingLocation.length === 1 ? 'y has' : 'ies have'} no storage location and will be skipped:`);
        missingLocation.forEach((e) => console.log(`     ${e._id} ${e.itemName}`));
    }

    // Accounts that still hold a Warehouse role inside Purchase
    const stranded = await User.find({ department: 'purchase', role: { $in: ['warehouse_manager', 'branch_manager'] } })
        .select('name username role branch isActive').lean();
    if (stranded.length) {
        console.log('\nWarehouse roles still in the Purchase department — move them to Warehouse in User Management:');
        stranded.forEach((u) => console.log(`   ${u.username} (${u.role}, branch "${u.branch || ''}", ${u.isActive ? 'active' : 'inactive'})`));
    }

    if (!APPLY) {
        console.log('\nDry run — nothing changed. Re-run with --apply to migrate.');
        return;
    }

    const affected = [...new Set([...toStock, ...legacyPending, ...unlinked])];
    if (!affected.length) {
        console.log('\nNothing to migrate.');
        return;
    }
    await Promise.all([StockBalance.init(), StockMovement.init()]); // unique keys must exist first

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFile = path.join(__dirname, `backup-warehouse-migration-${db.databaseName}-${stamp}.json`);
    fs.writeFileSync(backupFile, JSON.stringify({ purchaseentries: affected }, null, 2));
    console.log(`\nBackup written: ${backupFile}`);

    // 1. Master links
    let linked = 0;
    for (const e of unlinked) {
        const set = {};
        if (!e.item) set.item = (await W.resolveItem(e.itemName, e.unit, MIGRATION_USER))?._id;
        if (!e.storageLocationRef && W.normalizeKey(e.storageLocation)) set.storageLocationRef = (await W.resolveLocation(e.storageLocation, MIGRATION_USER))?._id;
        Object.keys(set).forEach((k) => set[k] === undefined && delete set[k]);
        if (Object.keys(set).length) { await PurchaseEntry.updateOne({ _id: e._id }, { $set: set }); linked += 1; }
    }
    console.log(`Linked to masters               : ${linked}`);

    // 2. Pending
    const pend = await PurchaseEntry.updateMany(
        { _id: { $in: legacyPending.map((e) => e._id) }, receiptStatus: { $exists: false } },
        { $set: { receiptStatus: 'pending' } }
    );
    console.log(`Set to pending                  : ${pend.modifiedCount}`);

    // 3. Stock
    let written = 0;
    let skipped = 0;
    let migratedEntries = 0;
    for (const { entry: e, events } of plans) {
        if (!W.normalizeKey(e.storageLocation)) continue;
        const fresh = await PurchaseEntry.findById(e._id).select('item storageLocationRef').lean();
        const identity = {
            itemKey: W.normalizeKey(e.itemName), itemName: String(e.itemName).trim(), item: fresh.item,
            locationKey: W.normalizeKey(e.storageLocation), locationName: String(e.storageLocation).trim(), location: fresh.storageLocationRef,
            unitKey: W.unitKey(e.unit), unit: W.displayUnit(e.unit),
        };
        const actor = (byUser, byName) => ({ createdBy: byUser || e.createdBy, createdByName: byName || e.createdByName, createdByRole: 'migration' });
        const base = {
            source: 'migration', item: identity.item, itemName: identity.itemName, location: identity.location,
            locationName: identity.locationName, unit: identity.unit,
        };

        const write = async (key, delta, totalField, quantity, fields) => {
            if (await StockMovement.exists({ key })) { skipped += 1; return StockMovement.findOne({ key }).lean(); }
            const change = await W.changeBalance({ identity, delta, totalField, quantity, replay: true });
            try {
                const m = await StockMovement.create({
                    ...base, ...fields, key, quantity,
                    balance: change.balance._id, balanceBefore: change.before, balanceAfter: change.after,
                    itemKey: identity.itemKey, locationKey: identity.locationKey, unitKey: identity.unitKey,
                });
                written += 1;
                return m.toObject();
            } catch (err) {
                await W.changeBalance({ balanceId: change.balance._id, delta: -delta, totalField, quantity: -quantity, replay: true });
                if (err.code === 11000) { skipped += 1; return StockMovement.findOne({ key }).lean(); }
                throw err;
            }
        };

        let receiptMovement = null;
        const dispatchIds = new Map();
        for (const ev of events) {
            if (ev.kind === 'receipt') {
                receiptMovement = await write(`legacy:receipt:${e._id}`, ev.qty, W.TOTAL_FIELD.receipt, ev.qty, {
                    type: 'receipt', direction: 'in', movementDate: ev.at,
                    purchaseEntry: e._id, supplier: e.supplier, invoiceNumber: e.invoiceNumber,
                    quantityPurchased: e.quantityPurchased, receivedToDate: e.quantityPurchased,
                    remarks: e.receiptNote || 'Received before the Warehouse Department (migrated)',
                    ...actor(e.receivedBy, e.receivedByName),
                });
            } else if (ev.kind === 'dispatch') {
                const returned = events.filter((x) => x.kind === 'return')
                    .reduce((n, r) => n + (r.parts || []).filter((p) => p.dispatch === ev).reduce((a, p) => a + p.qty, 0), 0);
                const m = await write(`legacy:dispatch:${ev.id}`, -ev.qty, W.TOTAL_FIELD.dispatch, ev.qty, {
                    type: 'dispatch', direction: 'out', movementDate: ev.at,
                    jobNumber: ev.row.jobNumber, destination: ev.row.location || '', returnedQuantity: fmt(returned),
                    purchaseEntry: e._id, remarks: ev.row.remark || '',
                    ...actor(ev.row.createdBy, ev.row.createdByName),
                });
                dispatchIds.set(ev, m);
            } else {
                const parts = [...(ev.parts || []).map((p) => ({ qty: p.qty, dispatch: dispatchIds.get(p.dispatch) }))];
                if (ev.unlinked) parts.push({ qty: ev.unlinked, dispatch: null });
                for (let i = 0; i < parts.length; i += 1) {
                    const p = parts[i];
                    await write(`legacy:return:${ev.id}${parts.length > 1 ? `:${i}` : ''}`, p.qty, W.TOTAL_FIELD.return, fmt(p.qty), {
                        type: 'return', direction: 'in', movementDate: ev.at,
                        dispatch: p.dispatch?._id, jobNumber: p.dispatch?.jobNumber, sourceLocationName: ev.row.location || '',
                        purchaseEntry: e._id, remarks: ev.row.location ? `Returned from ${ev.row.location}` : '',
                        ...actor(ev.row.createdBy, ev.row.createdByName),
                    });
                }
            }
        }

        // The entry now records what the Warehouse holds from it
        const now = new Date();
        const res = await PurchaseEntry.collection.updateOne(
            { _id: e._id, quantityReceived: { $exists: false } },
            {
                $set: {
                    receiptStatus: 'received', quantityReceived: e.quantityPurchased || 0, updatedAt: now,
                    ...(e.receivedAt ? {} : { receivedAt: receiptMovement?.movementDate || now, receivedByName: 'Before Warehouse records' }),
                },
                $push: {
                    receipts: {
                        _id: new mongoose.Types.ObjectId(), quantity: e.quantityPurchased || 0,
                        receivedDate: receiptMovement?.movementDate || e.receivedAt || e.createdAt, recordedAt: now,
                        byUser: e.receivedBy, byName: e.receivedByName || 'Before Warehouse records',
                        note: 'Brought into Warehouse stock by migration', movement: receiptMovement?._id,
                    },
                    activity: {
                        action: 'updated', at: now, byName: 'System', byRole: 'migration',
                        note: `Brought into Warehouse stock: received ${e.quantityPurchased || 0}`
                            + `, ${(e.dispatches || []).length} dispatch(es) and ${(e.returns || []).length} return(s) carried over`,
                    },
                },
            }
        );
        migratedEntries += res.modifiedCount;
    }
    console.log(`Entries brought into stock      : ${migratedEntries}`);
    console.log(`Movements written / already there: ${written} / ${skipped}`);
    console.log('\nDone. Run with --verify to check balances against the ledger.');
};

// Every balance must equal the sum of its movements; every receipt total and
// every dispatch's returned quantity must match the movements behind them.
const verify = async () => {
    const [balances, sums, receipts, returns, dispatches] = await Promise.all([
        StockBalance.find().lean(),
        StockMovement.aggregate([{ $group: {
            _id: '$balance',
            qty: { $sum: { $cond: [{ $eq: ['$direction', 'in'] }, '$quantity', { $multiply: ['$quantity', -1] }] } },
            received: { $sum: { $cond: [{ $eq: ['$type', 'receipt'] }, '$quantity', 0] } },
            dispatched: { $sum: { $cond: [{ $eq: ['$type', 'dispatch'] }, '$quantity', 0] } },
            returned: { $sum: { $cond: [{ $eq: ['$type', 'return'] }, '$quantity', 0] } },
            adjIn: { $sum: { $cond: [{ $and: [{ $eq: ['$type', 'adjustment'] }, { $eq: ['$direction', 'in'] }] }, '$quantity', 0] } },
            adjOut: { $sum: { $cond: [{ $and: [{ $eq: ['$type', 'adjustment'] }, { $eq: ['$direction', 'out'] }] }, '$quantity', 0] } },
        } }]),
        StockMovement.aggregate([{ $match: { type: 'receipt' } }, { $group: { _id: '$purchaseEntry', qty: { $sum: '$quantity' } } }]),
        StockMovement.aggregate([{ $match: { type: 'return', dispatch: { $ne: null } } }, { $group: { _id: '$dispatch', qty: { $sum: '$quantity' } } }]),
        StockMovement.find({ type: 'dispatch' }).select('quantity returnedQuantity').lean(),
    ]);
    const near = (a, b) => Math.abs((a || 0) - (b || 0)) < 1e-6;
    const byBalance = new Map(sums.map((s) => [String(s._id), s]));
    let problems = 0;

    for (const b of balances) {
        const s = byBalance.get(String(b._id)) || { qty: 0, received: 0, dispatched: 0, returned: 0, adjIn: 0, adjOut: 0 };
        const ok = near(b.quantity, s.qty) && near(b.totalReceived, s.received) && near(b.totalDispatched, s.dispatched)
            && near(b.totalReturned, s.returned) && near(b.totalAdjustedIn, s.adjIn) && near(b.totalAdjustedOut, s.adjOut);
        if (ok) continue;
        problems += 1;
        console.log(`Balance ${b.locationName} · ${b.itemName} (${b.unit}): stored ${b.quantity}, ledger ${fmt(s.qty)}`);
        if (REPAIR) {
            await StockBalance.updateOne({ _id: b._id }, { $set: {
                quantity: fmt(s.qty), totalReceived: fmt(s.received), totalDispatched: fmt(s.dispatched),
                totalReturned: fmt(s.returned), totalAdjustedIn: fmt(s.adjIn), totalAdjustedOut: fmt(s.adjOut),
            } });
            console.log('   repaired from the ledger');
        }
    }
    const orphan = sums.filter((s) => !balances.some((b) => String(b._id) === String(s._id)));
    orphan.forEach((s) => { problems += 1; console.log(`Movements point at a missing balance ${s._id}`); });

    const entries = await PurchaseEntry.find({ quantityReceived: { $gt: 0 } }).select('itemName quantityReceived').lean();
    const recByEntry = new Map(receipts.map((r) => [String(r._id), r.qty]));
    entries.forEach((e) => {
        if (near(e.quantityReceived, recByEntry.get(String(e._id)))) return;
        problems += 1;
        console.log(`Entry ${e._id} ${e.itemName}: received ${e.quantityReceived}, receipt movements ${fmt(recByEntry.get(String(e._id)) || 0)}`);
    });
    const retByDispatch = new Map(returns.map((r) => [String(r._id), r.qty]));
    dispatches.forEach((d) => {
        if (near(d.returnedQuantity, retByDispatch.get(String(d._id)))) return;
        problems += 1;
        console.log(`Dispatch ${d._id}: returnedQuantity ${d.returnedQuantity}, return movements ${fmt(retByDispatch.get(String(d._id)) || 0)}`);
    });
    const negative = balances.filter((b) => b.quantity < -1e-9);
    negative.forEach((b) => { problems += 1; console.log(`Negative stock: ${b.locationName} · ${b.itemName} = ${b.quantity}`); });

    console.log(`\nChecked ${balances.length} balances, ${entries.length} received entries, ${dispatches.length} dispatches: `
        + (problems ? `${problems} problem(s)${REPAIR ? ' (balances repaired where possible)' : ''}` : 'all consistent'));
    if (problems && !REPAIR) process.exitCode = 2;
};

run()
    .then(() => mongoose.disconnect())
    .catch(async (err) => {
        console.error('Migration failed:', err.message);
        await mongoose.disconnect().catch(() => {});
        process.exit(1);
    });
