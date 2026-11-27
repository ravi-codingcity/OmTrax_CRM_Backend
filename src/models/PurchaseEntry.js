const mongoose = require('mongoose');

// LEGACY — dispatches recorded against a purchase entry before the Warehouse
// Department existed. Kept read-only for history; new dispatches are Warehouse
// stock movements (see StockMovement) and are never written here.
const dispatchSchema = new mongoose.Schema({
    dispatchDate: { type: Date, default: Date.now },
    quantity: { type: Number, required: true, min: 0 },
    jobNumber: { type: String, trim: true, required: [true, 'Job number is required'] },
    location: { type: String, trim: true }, // destination / movement location
    remark: { type: String, trim: true }, // optional dispatch note
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    createdByName: { type: String, trim: true }
}, { timestamps: true });

// LEGACY — returns recorded against a purchase entry before the Warehouse
// Department existed. Kept read-only for history (see dispatchSchema).
const returnSchema = new mongoose.Schema({
    returnDate: { type: Date, default: Date.now },
    quantity: { type: Number, required: true, min: 0 },
    location: { type: String, trim: true }, // location the material is returned to/from
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    createdByName: { type: String, trim: true }
}, { timestamps: true });

// One line in the material's lifecycle audit trail
// (Purchase → Received/Not Received → Dispatch → Return).
const activitySchema = new mongoose.Schema({
    action: {
        type: String,
        enum: [
            'purchased', 'received', 'partially_received', 'receipt_closed', 'not_received',
            'dispatch', 'return', 'updated'
        ],
        required: true
    },
    at: { type: Date, default: Date.now },
    byUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    byName: { type: String, trim: true },
    byRole: { type: String, trim: true },
    note: { type: String, trim: true },
    quantity: { type: Number },
    jobNumber: { type: String, trim: true }
}, { _id: false });

// One physical receipt confirmed by the Warehouse. A purchase may arrive in
// several deliveries, so an entry can carry several receipts. Each one points
// at the stock movement that added it to the location's stock.
const receiptSchema = new mongoose.Schema({
    quantity: { type: Number, required: true, min: 0 },
    receivedDate: { type: Date },             // date the material arrived
    recordedAt: { type: Date, default: Date.now },
    byUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    byName: { type: String, trim: true },
    note: { type: String, trim: true },
    movement: { type: mongoose.Schema.Types.ObjectId, ref: 'StockMovement' }
}, { _id: true });

const purchaseEntrySchema = new mongoose.Schema({
    // Procurement details
    itemName: { type: String, required: [true, 'Item name is required'], trim: true, index: true },
    // The material's Item master record — the same id the Warehouse uses
    item: { type: mongoose.Schema.Types.ObjectId, ref: 'Item' },
    // Where the purchased material is to be received (warehouse / branch / office)
    storageLocation: { type: String, trim: true, index: true },
    storageLocationRef: { type: mongoose.Schema.Types.ObjectId, ref: 'StorageLocation' },
    supplier: { type: String, trim: true }, // supplier / vendor
    purchaseDate: { type: Date, default: Date.now },
    quantityPurchased: { type: Number, required: [true, 'Quantity is required'], min: 0 },
    unit: { type: String, trim: true },
    unitPrice: { type: Number, default: 0, min: 0 },
    // GST. Optional — entries recorded before GST was captured have neither.
    gstRate: { type: Number, min: 0, max: 100 },
    gstAmount: { type: Number, min: 0 },
    totalAmount: { type: Number, default: 0, min: 0 },
    invoiceNumber: { type: String, trim: true },
    remarks: { type: String, trim: true },

    // Warehouse receipt. A new purchase starts "pending" and appears in the
    // Warehouse as incoming stock. The Warehouse user for storageLocation
    // confirms what physically arrived — in one or several deliveries
    // ("partially_received") — or marks it "not_received". Only confirmed
    // quantities are added to stock, and only by the Warehouse.
    receiptStatus: {
        type: String,
        enum: ['pending', 'partially_received', 'received', 'not_received'],
        default: 'pending',
        index: true
    },
    // Total confirmed so far. Left unset on records received before the
    // Warehouse existed until the migration brings them into stock.
    quantityReceived: { type: Number, min: 0 },
    receipts: [receiptSchema],
    // When a delivery is closed short: how much never arrived, and why
    shortQuantity: { type: Number, min: 0 },
    discrepancyNote: { type: String, trim: true },
    receivedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    receivedByName: { type: String, trim: true },
    receivedAt: { type: Date },
    receiptNote: { type: String, trim: true },

    // LEGACY lifecycle records (read-only history, see dispatchSchema)
    dispatches: [dispatchSchema],
    returns: [returnSchema],

    // Full lifecycle audit trail (Purchase → Received → Updated …)
    activity: [activitySchema],

    // LEGACY per-entry stock totals from before the Warehouse Department.
    // No longer maintained: stock lives in StockBalance / StockMovement.
    totalDispatched: { type: Number, default: 0 },
    totalReturned: { type: Number, default: 0 },
    availableStock: { type: Number, default: 0 },

    department: {
        type: String,
        enum: ['relocation', 'hr', 'purchase'],
        default: 'purchase',
        index: true
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    createdByName: { type: String, trim: true },
    createdByUsername: { type: String, trim: true }, // login username, for traceability
    createdByBranch: { type: String, trim: true },   // creator's branch / location snapshot
    isActive: { type: Boolean, default: true }
}, {
    timestamps: true
});

purchaseEntrySchema.index({ department: 1, createdAt: -1 });

module.exports = mongoose.model('PurchaseEntry', purchaseEntrySchema);
