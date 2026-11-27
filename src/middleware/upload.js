/**
 * Multipart upload handling for KYC documents.
 *
 * Files are held in memory and streamed straight to Cloudinary by the service —
 * nothing is written to disk. The app's global express.json() 1mb limit does not
 * apply to multipart bodies, so the limits configured here are the ones that
 * matter for uploads.
 *
 * Multer enforces a first pass (size ceiling, obvious mime rejects) and the
 * request is then re-validated in kycValidator, which also checks the file
 * extension. A caller hitting the API directly cannot get past both.
 */

const multer = require('multer');
const path = require('path');
const kycLog = require('../utils/kycLog');
const {
    MAX_FILE_BYTES, MAX_FILE_MB, MAX_FILES, KYC_CHUNK_BYTES,
    ALLOWED_TYPES, ALLOWED_EXTENSIONS, ALLOWED_LABEL,
    allowedTypesFor, allowedExtensionsFor, allowedLabelFor,
} = require('../constants/kycConstants');

/**
 * Is this file acceptable for this document slot? Used for whole files here
 * and for documents uploaded in pieces (checked on every piece).
 */
const isAcceptedFile = (field, originalName, mimetype) => {
    const ext = path.extname(originalName || '').slice(1).toLowerCase();
    // Accepted formats depend on the slot: the two template documents also take
    // .doc / .docx, everything else keeps the original rules.
    const byMime = allowedTypesFor(field)[mimetype];

    // Both the declared mime type and the real extension have to be acceptable.
    return !!(byMime && allowedExtensionsFor(field).includes(ext) && byMime.ext.includes(ext));
};

const formatRefusal = (field, originalName) =>
    `"${originalName}" is not an accepted format. Upload ${allowedLabelFor(field)} only.`;

const fileFilter = (req, file, cb) => {
    if (isAcceptedFile(file.fieldname, file.originalname, file.mimetype)) return cb(null, true);
    cb(new Error(formatRefusal(file.fieldname, file.originalname)));
};

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES },
    fileFilter,
});

/**
 * Accept any combination of the KYC document slots. `.any()` keeps the public
 * form flexible — a vendor may send some documents and not others — while the
 * validator maps each fieldname onto a known docType and rejects the rest.
 */
const kycDocuments = upload.any();

/**
 * One piece of a document (see KYC_CHUNK_BYTES): a single `chunk` part plus a
 * few short text fields describing the file it belongs to.
 */
const pieceParser = multer({
    storage: multer.memoryStorage(),
    // One byte of headroom: multer treats a part of exactly `fileSize` bytes as
    // over the limit. The exact length of every piece is checked when stored.
    limits: { fileSize: KYC_CHUNK_BYTES + 1, files: 1, fields: 12, fieldSize: 1024 },
}).single('chunk');
const kycChunk = (req, res, next) => {
    req.kycPiece = true;
    pieceParser(req, res, next);
};

/**
 * Turn multer's own errors into the app's standard JSON envelope, so an
 * oversized file reads as a clear message rather than a 500.
 */
const handleUploadErrors = (err, req, res, next) => {
    // KYC submissions are tagged by kycLog.begin; record why the body was refused,
    // including errors the app's general handler would not log in production
    // (e.g. the connection dropping part-way through the upload)
    if (req.kyc) kycLog.error(req, 'upload could not be read', err);
    if (err instanceof multer.MulterError) {
        const message = {
            LIMIT_FILE_SIZE: req.kycPiece
                ? 'Part of a document arrived damaged. Please submit again.'
                : `Each document must be under ${MAX_FILE_MB} MB.`,
            LIMIT_FILE_COUNT: `Upload at most ${MAX_FILES} documents.`,
            LIMIT_UNEXPECTED_FILE: 'Unexpected file field.',
        }[err.code] || 'File upload failed.';
        return res.status(400).json({ success: false, message });
    }
    if (err && /not an accepted format/.test(err.message)) {
        return res.status(400).json({ success: false, message: err.message });
    }
    return next(err);
};

module.exports = {
    upload, kycDocuments, kycChunk, handleUploadErrors, isAcceptedFile, formatRefusal,
    MAX_FILE_BYTES, MAX_FILE_MB, MAX_FILES,
};
