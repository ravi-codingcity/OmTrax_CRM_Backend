const User = require('../models/User');
const Notification = require('../models/Notification');
const { WAREHOUSE_ROLES } = require('../utils/department');
const { nameRegex, normalizeKey, displayUnit } = require('./warehouseService');

// Notifications between Purchase and the Warehouse about one purchase entry.
// Each is addressed to a single person (forRole 'none'), so it does not also
// reach everyone else who holds the same role.

// A short label for a material: "Item @ Location"
const materialLabel = (entry) =>
    `${entry.itemName || 'Material'}${entry.storageLocation ? ` @ ${entry.storageLocation}` : ''}`;

const send = async (payload) => {
    try {
        await Notification.create({ forRole: 'none', ...payload });
    } catch (err) {
        console.error('Purchase/Warehouse notification failed:', err.message);
    }
};

// The Warehouse users responsible for a storage location
const findWarehouseUsers = async (locationName) => {
    if (!normalizeKey(locationName)) return [];
    return User.find({
        department: 'warehouse',
        isActive: true,
        role: { $in: WAREHOUSE_ROLES },
        branch: nameRegex(locationName),
    }).select('_id name role');
};

// A purchase is on its way to a location: tell that location's Warehouse users
const notifyIncoming = async (entry, actor) => {
    const users = await findWarehouseUsers(entry.storageLocation);
    await Promise.all(users.map((u) => send({
        type: 'purchase_receipt_request',
        department: 'warehouse',
        purchaseEntry: entry._id,
        companyName: materialLabel(entry),
        remark: `Qty ${entry.quantityPurchased} ${displayUnit(entry.unit)}`.trim()
            + (entry.supplier ? ` · from ${entry.supplier}` : ''),
        salesPerson: actor.id || actor._id,
        salesPersonName: actor.name,
        forUser: u._id,
    })));
};

// Tell the person who recorded the purchase what the Warehouse confirmed
const notifyCreator = async (entry, type, actor, remark) => {
    const creator = entry.createdBy?._id || entry.createdBy;
    if (!creator) return;
    await send({
        type,
        department: 'purchase',
        purchaseEntry: entry._id,
        companyName: materialLabel(entry),
        remark,
        salesPerson: actor.id || actor._id,
        salesPersonName: actor.name,
        forUser: creator,
    });
};

module.exports = { notifyIncoming, notifyCreator, findWarehouseUsers, materialLabel };
