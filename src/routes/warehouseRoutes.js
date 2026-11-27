const express = require('express');
const router = express.Router();
const warehouseController = require('../controllers/warehouseController');
const { protect, allowDepartment } = require('../middleware/auth');
const { isAdminLevel, isWarehouseUser } = require('../utils/department');

// Warehouse Department. Members of the department (Warehouse Manager, Branch
// Manager) and administrators only — no other department is let in. Which
// location a user may act on is decided per request (see warehouseService).
router.use(protect, allowDepartment('warehouse'), (req, res, next) => {
    if (isAdminLevel(req.user) || isWarehouseUser(req.user)) return next();
    return res.status(403).json({ success: false, message: 'Access restricted to Warehouse staff' });
});

router.get('/locations', warehouseController.getLocations);
router.get('/stats', warehouseController.getStats);

// Incoming stock = purchase entries awaiting receipt (the same records Purchase saved)
router.get('/incoming', warehouseController.getIncoming);
router.get('/incoming/:id', warehouseController.getIncomingEntry);
router.post('/incoming/:id/receive', warehouseController.receive);
router.post('/incoming/:id/not-received', warehouseController.notReceived);

// Stock held, and everything that changes it
router.get('/stock', warehouseController.getStock);
router.get('/movements', warehouseController.getMovements);
router.post('/dispatches', warehouseController.dispatch);
router.post('/returns', warehouseController.returnStock);
router.post('/adjustments', warehouseController.adjust);

module.exports = router;
