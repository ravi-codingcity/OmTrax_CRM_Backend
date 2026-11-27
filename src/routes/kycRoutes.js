const express = require('express');
const router = express.Router();
const kycController = require('../controllers/kycController');
const { kycDocuments, kycChunk, handleUploadErrors } = require('../middleware/upload');
const rateLimit = require('../middleware/rateLimit');
const kycLog = require('../utils/kycLog');

/**
 * PUBLIC routes — deliberately NOT behind `protect`.
 *
 * The vendor filling in a KYC form has no CRM account. Authorisation comes from
 * the 64-hex token in the URL, which maps to exactly one vendor, expires, and
 * stops working once the form is submitted.
 *
 * Both endpoints are rate-limited so the token space cannot be brute-forced and
 * the upload path cannot be abused.
 */

const readLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 60 });
const submitLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10 });
// Documents arrive in 96 KiB pieces: a full form (16 documents of 1 MB) is
// about 180 pieces, so this allows a few complete attempts an hour
const chunkLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 600 });

router.get('/:token', readLimiter, kycController.getKycForm);

// One piece of a document. The hosting does not pass on requests of 128 KiB or
// more, so documents are uploaded in pieces and the form is submitted after.
router.post(
    '/:token/chunk',
    kycLog.tag,
    chunkLimiter,
    kycChunk,              // one piece, held in memory until stored
    handleUploadErrors,
    kycController.receiveChunk
);

router.post(
    '/:token',
    kycLog.begin,          // log every stage of the attempt under one reference
    submitLimiter,
    kycDocuments,          // multipart parsing (memory storage)
    handleUploadErrors,    // turn multer errors into the standard JSON envelope
    kycController.submitKyc
);

module.exports = router;
