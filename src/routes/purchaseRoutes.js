const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const purchaseController = require('../controllers/purchaseController');
const itemController = require('../controllers/itemController');
const supplierController = require('../controllers/supplierController');
const storageLocationController = require('../controllers/storageLocationController');
const { protect, authorize, allowDepartment } = require('../middleware/auth');

const entryValidation = [
    body('itemName').trim().notEmpty().withMessage('Item name is required'),
    // Where the Warehouse is to receive it — without one nobody can confirm receipt
    body('storageLocation').trim().notEmpty().withMessage('Storage location is required'),
    body('quantityPurchased').notEmpty().withMessage('Quantity is required').isFloat({ min: 0 }).withMessage('Quantity must be a positive number'),
    body('gstRate').optional({ values: 'falsy' }).isFloat({ min: 0, max: 100 }).withMessage('GST % must be between 0 and 100')
];

// All purchase routes require auth + membership of the purchase department (or admin)
router.use(protect, allowDepartment('purchase'));

// Item catalogue / autocomplete
router.route('/items')
    .get(itemController.getItems)
    .post(itemController.createItem);

// Supplier master / autocomplete
router.route('/suppliers')
    .get(supplierController.getSuppliers)
    .post(supplierController.createSupplier);

// Storage location master (warehouse / branch) / autocomplete
router.route('/locations')
    .get(storageLocationController.getLocations)
    .post(storageLocationController.createLocation);

// Purchase dashboard. Stock, receiving, dispatch and returns are served by
// the Warehouse Department (/api/warehouse), not here.
router.get('/stats', purchaseController.getStats);

// Purchase entries
router.route('/entries')
    .get(purchaseController.getEntries)
    .post(entryValidation, purchaseController.createEntry);

router.route('/entries/:id')
    .get(purchaseController.getEntry)
    .put(purchaseController.updateEntry)
    .delete(authorize('admin', 'director'), purchaseController.deleteEntry);

module.exports = router;
