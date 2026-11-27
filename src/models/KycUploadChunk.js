const mongoose = require('mongoose');
const { KYC_STAGED_TTL_SECONDS } = require('../constants/kycConstants');

/**
 * One piece of a document a vendor is uploading through the public KYC form.
 *
 * The hosting does not pass on request bodies of 128 KiB or more, so the form
 * sends each document in pieces (see KYC_CHUNK_BYTES) and then submits the
 * form, naming the uploads. The pieces are reassembled at submission and go
 * through exactly the same validation and Cloudinary upload as before.
 *
 * Pieces are kept here rather than in memory or on disk because the app may
 * run as several processes, and the server's own disk is what the hosting
 * problem affects. They are deleted once the submission is saved; anything
 * left over (an abandoned form) expires automatically.
 */
const kycUploadChunkSchema = new mongoose.Schema({
    // The vendor whose KYC link the piece was sent through
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
    // Chosen by the vendor's browser, one per document
    uploadId: { type: String, required: true },
    // Which document slot, and the file as the vendor named it
    field: { type: String, required: true },
    fileName: { type: String, required: true },
    mimeType: { type: String, required: true },
    // The whole file: its size and how many pieces it was split into
    size: { type: Number, required: true },
    chunks: { type: Number, required: true },
    index: { type: Number, required: true },
    data: { type: Buffer, required: true },
    // Set on piece 0 by the request that first finds the document complete, so
    // its arrival is reported once even when its pieces finish together
    reported: { type: Boolean },
    createdAt: { type: Date, default: Date.now, expires: KYC_STAGED_TTL_SECONDS },
});

// A piece sent twice (a retry after a dropped connection) replaces itself
kycUploadChunkSchema.index({ vendor: 1, uploadId: 1, index: 1 }, { unique: true });

module.exports = mongoose.model('KycUploadChunk', kycUploadChunkSchema);
