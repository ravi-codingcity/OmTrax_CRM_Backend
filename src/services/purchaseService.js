const { isAdminLevel } = require('../utils/department');

// Purchase domain services. Purchase records what was bought and where it is
// to be received; it does not hold or move stock — that is the Warehouse
// Department's job (see warehouseService).

// --- Location-scoped viewing ----------------------------------------------

// Warehouse / Branch Managers used to sit in Purchase. An account that has not
// yet been moved to the Warehouse department keeps seeing only its own
// location's purchases, exactly as before.
const LOCATION_ROLES = ['warehouse_manager', 'branch_manager'];

const isLocationManager = (user) => !!user && LOCATION_ROLES.includes(user.role);

// A location manager is responsible for the storage location whose name matches
// their `branch` (case-insensitive). This is how a location is "assigned".
const matchesLocation = (user, locationName) => {
    if (!user || !locationName) return false;
    return (user.branch || '').trim().toLowerCase() === String(locationName).trim().toLowerCase();
};

// --- Editing ----------------------------------------------------------------

// Write access to a purchase record:
//  - CRM Admin can modify anything
//  - other Purchase staff may only modify records they personally created
const canModifyEntry = (entry, user) => {
    if (!user) return false;
    if (isAdminLevel(user)) return true;
    const owner = entry?.createdBy ? String(entry.createdBy._id || entry.createdBy) : '';
    return !!owner && owner === String(user.id);
};

// Once the Warehouse has acted on a purchase, the fields that decide what
// stock it became — material, quantity, unit and location — are fixed.
// Changing them afterwards would make the record disagree with the stock it
// produced. Price, invoice, supplier, date, GST and remarks stay editable.
const STOCK_FIELDS = ['itemName', 'storageLocation', 'quantityPurchased', 'unit'];

const warehouseHasActed = (entry) =>
    (entry?.quantityReceived || 0) > 0 ||
    ['received', 'partially_received', 'not_received'].includes(entry?.receiptStatus);

// GST on a line: amount = (qty × price) × rate%, total = taxable + GST.
// An explicit total typed by the user still wins (as before GST existed).
const computeAmounts = ({ quantityPurchased, unitPrice, gstRate, totalAmount }) => {
    const qty = Number(quantityPurchased) || 0;
    const price = Number(unitPrice) || 0;
    const taxable = Math.round(qty * price * 100) / 100;
    const hasRate = gstRate !== undefined && gstRate !== null && gstRate !== '';
    const rate = hasRate ? Number(gstRate) : undefined;
    const gstAmount = hasRate ? Math.round(taxable * rate) / 100 : undefined;
    const explicit = totalAmount !== undefined && totalAmount !== null && totalAmount !== '';
    return {
        gstRate: rate,
        gstAmount,
        totalAmount: explicit ? Number(totalAmount) : Math.round((taxable + (gstAmount || 0)) * 100) / 100,
    };
};

module.exports = {
    canModifyEntry, isLocationManager, matchesLocation, LOCATION_ROLES,
    STOCK_FIELDS, warehouseHasActed, computeAmounts,
};
