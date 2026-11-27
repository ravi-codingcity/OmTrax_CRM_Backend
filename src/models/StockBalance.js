const mongoose = require('mongoose');

// Current stock of one material at one storage location, in one unit.
//
// Owned by the Warehouse Department. Every change goes through a single atomic
// update that is guarded in the query itself (e.g. "only if quantity >= n"),
// so two people dispatching at the same moment can never take the balance
// below zero. Each change is also written to StockMovement, the history this
// balance can always be rebuilt from.
//
// The unit is part of the identity: the same material has been bought by the
// Metre and by the Roll at one location, and those quantities cannot be added.
const stockBalanceSchema = new mongoose.Schema({
    // Normalised identity (lower-case, single-spaced) — the unique key
    itemKey: { type: String, required: true },
    locationKey: { type: String, required: true },
    unitKey: { type: String, default: '' },

    // Display values and master-record links
    item: { type: mongoose.Schema.Types.ObjectId, ref: 'Item' },
    itemName: { type: String, required: true, trim: true },
    location: { type: mongoose.Schema.Types.ObjectId, ref: 'StorageLocation' },
    locationName: { type: String, required: true, trim: true },
    unit: { type: String, trim: true, default: '' },

    // Available now
    quantity: { type: Number, default: 0 },

    // Running totals of every movement that touched this balance
    totalReceived: { type: Number, default: 0 },
    totalDispatched: { type: Number, default: 0 },
    totalReturned: { type: Number, default: 0 },
    totalAdjustedIn: { type: Number, default: 0 },
    totalAdjustedOut: { type: Number, default: 0 },
    lastMovementAt: { type: Date }
}, {
    timestamps: true
});

stockBalanceSchema.index({ itemKey: 1, locationKey: 1, unitKey: 1 }, { unique: true });
stockBalanceSchema.index({ locationKey: 1, itemKey: 1 });

module.exports = mongoose.model('StockBalance', stockBalanceSchema);
