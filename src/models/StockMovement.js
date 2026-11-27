const mongoose = require('mongoose');

// The Warehouse stock ledger: one immutable row per change to a StockBalance.
//
//   receipt     — confirmed delivery of a Purchase Entry into its location (in)
//   dispatch    — material sent out of a location, against a Job Number (out)
//   return      — dispatched material coming back into a location (in)
//   adjustment  — a correction with a recorded reason (in or out)
//
// Rows are never edited or deleted. A mistake is corrected by a new
// adjustment, so the history always shows what happened and who did it. The
// only field that changes after insert is `returnedQuantity` on a dispatch,
// which counts how much of it has come back (guarded so it never exceeds the
// dispatched quantity).
const MOVEMENT_TYPES = ['receipt', 'dispatch', 'return', 'adjustment'];

const stockMovementSchema = new mongoose.Schema({
    type: { type: String, enum: MOVEMENT_TYPES, required: true, index: true },
    direction: { type: String, enum: ['in', 'out'], required: true },
    // 'migration' rows were created from Purchase records made before the
    // Warehouse Department existed
    source: { type: String, enum: ['warehouse', 'migration'], default: 'warehouse' },

    // Idempotency key — one row per real-world event. Stops a double-submitted
    // form, or a migration run twice, from moving stock twice.
    key: { type: String, required: true, unique: true },

    // The balance that changed, and its quantity either side of the change
    balance: { type: mongoose.Schema.Types.ObjectId, ref: 'StockBalance', index: true },
    balanceBefore: { type: Number },
    balanceAfter: { type: Number },

    // Material and location (snapshot of the balance identity)
    item: { type: mongoose.Schema.Types.ObjectId, ref: 'Item' },
    itemName: { type: String, trim: true },
    itemKey: { type: String, index: true },
    location: { type: mongoose.Schema.Types.ObjectId, ref: 'StorageLocation' },
    locationName: { type: String, trim: true },   // where stock changed
    locationKey: { type: String, index: true },
    unit: { type: String, trim: true },
    unitKey: { type: String },

    quantity: { type: Number, required: true, min: 0 },
    movementDate: { type: Date, default: Date.now }, // business date entered by the user

    // Receipt: the Purchase Entry it came from
    purchaseEntry: { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseEntry', index: true },
    purchaseReceipt: { type: mongoose.Schema.Types.ObjectId }, // the receipt row on that entry
    supplier: { type: String, trim: true },
    invoiceNumber: { type: String, trim: true },
    quantityPurchased: { type: Number },
    receivedToDate: { type: Number },  // entry total received after this receipt
    shortQuantity: { type: Number },   // set when this receipt closed the delivery short

    // Dispatch
    jobNumber: { type: String, trim: true },
    destination: { type: String, trim: true },
    returnedQuantity: { type: Number, default: 0, min: 0 },

    // Return: the dispatch it reverses and where it came back from
    dispatch: { type: mongoose.Schema.Types.ObjectId, ref: 'StockMovement', index: true },
    sourceLocationName: { type: String, trim: true },

    remarks: { type: String, trim: true },
    reason: { type: String, trim: true }, // adjustments

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    createdByName: { type: String, trim: true },
    createdByRole: { type: String, trim: true }
}, {
    timestamps: true
});

stockMovementSchema.index({ createdAt: -1 });
stockMovementSchema.index({ locationKey: 1, createdAt: -1 });
stockMovementSchema.index({ type: 1, locationKey: 1, createdAt: -1 });

module.exports = mongoose.model('StockMovement', stockMovementSchema);
module.exports.MOVEMENT_TYPES = MOVEMENT_TYPES;
