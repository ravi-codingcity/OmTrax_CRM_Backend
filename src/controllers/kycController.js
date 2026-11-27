/**
 * PUBLIC Vendor KYC form controller.
 *
 * The vendor has no CRM account, so these routes sit outside `protect`. The
 * secret is the 64-hex token in the URL: it identifies exactly one vendor,
 * expires, and stops working once the form is submitted.
 *
 * Business logic lives in services/kycService.js; validation in
 * validators/kycValidator.js. This file only handles the HTTP layer.
 */

const Notification = require('../models/Notification');
const Vendor = require('../models/Vendor');
const kycService = require('../services/kycService');
const kycLog = require('../utils/kycLog');
const { isConfigured, destroy } = require('../services/cloudinaryService');
const { notifyRoles } = require('./vendorController');
const { FINANCE_ROLES } = require('../utils/department');
const {
    KYC_DOCUMENTS, MAX_FILE_MB, ALLOWED_LABEL, ALLOWED_EXTENSIONS,
    OTHER_SERVICES, PURCHASE_KYC_EXTRA_OPTIONS, URP_VALUE, isUrp,
    INDIAN_STATES, CITIES_BY_STATE, ALL_INDIA, COMPANY_SIZES, formConfig, documentsForType,
    allowedExtensionsFor, allowedLabelFor,
} = require('../constants/kycConstants');
const Item = require('../models/Item');
const { MASTER_ITEMS } = require('../constants/purchaseConstants');

/**
 * Material options for the KYC form's dropdown.
 *
 * Sourced from the Purchase Department's item master — whatever the Purchase
 * Manager maintains there becomes selectable here, so nothing is hard-coded and
 * new materials appear automatically. Merged with the predefined master list and
 * de-duplicated, mirroring what itemController.getItems does internally.
 *
 * Only names are exposed; no pricing, supplier or stock data reaches the vendor.
 */
const materialOptions = async () => {
    try {
        const dbItems = await Item.find({ isActive: true }).select('name').lean();
        const seen = new Set();
        const names = [];
        // The item master's materials, plus the Purchase-only extras
        [...dbItems.map((i) => i.name), ...MASTER_ITEMS.map((i) => i.name), ...PURCHASE_KYC_EXTRA_OPTIONS].forEach((n) => {
            const key = String(n || '').trim().toLowerCase();
            if (!key || seen.has(key)) return;
            seen.add(key);
            names.push(String(n).trim());
        });
        return names.sort((a, b) => a.localeCompare(b));
    } catch (err) {
        console.error('Material options lookup failed:', err.message);
        // The form is still usable with services alone
        return [...MASTER_ITEMS.map((i) => i.name), ...PURCHASE_KYC_EXTRA_OPTIONS].sort((a, b) => a.localeCompare(b));
    }
};

// @desc    Fetch the form behind a KYC link (what the vendor sees)
// @route   GET /api/kyc/:token
// @access  Public
/**
 * What a Correction KYC Link adds to the form payload: the selected details and
 * documents, the department's note, and — for each selected document — the
 * name of the file currently on record, so the vendor knows what is being
 * replaced. File URLs are never sent. Bank details and additional information
 * are pre-filled only when they are being corrected.
 */
const correctionPayload = (vendor, round) => {
    const selected = kycService.selectedCorrectionFields(vendor, round);
    const keys = new Set(selected.map((f) => f.key));
    const currentDocuments = {};
    selected.filter((f) => f.type === 'document').forEach((f) => {
        const doc = [...(vendor.kycDocuments || [])].reverse().find((d) => d.docType === f.docType);
        if (doc) currentDocuments[f.key] = { originalName: doc.originalName, uploadedAt: doc.uploadedAt };
    });
    return {
        ...(keys.has('bankDetails') ? {
            bankName: vendor.bankName || '',
            accountHolderName: vendor.accountHolderName || '',
            accountNumber: vendor.accountNumber || '',
            ifscCode: vendor.ifscCode || '',
        } : {}),
        ...(keys.has('additionalInfo') ? { kycAdditionalInfo: vendor.kycAdditionalInfo || '' } : {}),
        correction: {
            round: round.round,
            vendorNote: round.vendorNote || '',
            fields: selected.map(({ key, label, type, bodyFields, list, isTemplate, requiresGst }) => ({
                key, label, type,
                ...(type === 'field' ? { bodyFields, list } : { isTemplate, requiresGst }),
            })),
            currentDocuments,
        },
    };
};

exports.getKycForm = async (req, res) => {
    try {
        const { vendor, error, reason, correction } = await kycService.resolveToken(req.params.token);

        if (error) {
            return res.status(reason === 'already_submitted' ? 409 : 410).json({
                success: false,
                message: error,
                status: reason,
                // Enough for a legitimate vendor to know they are in the right place
                vendorName: vendor?.nameIsPlaceholder ? null : (vendor?.vendorName || null),
            });
        }

        const form = formConfig(vendor.kycType);

        res.status(200).json({
            success: true,
            data: {
                // Pre-filled from whatever Purchase/Finance already recorded
                // Blank when the stored name is our internal placeholder — the
                // vendor types their own name rather than seeing a request id.
                vendorName: vendor.nameIsPlaceholder ? '' : (vendor.vendorName || ''),
                companyName: vendor.companyName || '',
                contactPerson: vendor.contactPerson || '',
                email: vendor.email || '',
                phone: vendor.phone || '',
                address: vendor.address || '',
                city: vendor.city || '',
                state: vendor.state || '',
                pincode: vendor.pincode || '',
                gstNumber: vendor.gstNumber || '',
                panNumber: vendor.panNumber || '',
                materials: (vendor.materials || []).map((m) => ({ materialName: m.materialName })),
                services: (vendor.services || []).map((sv) => ({ serviceName: sv.serviceName })),
                // Dropdown sources: materials come from the Purchase Department's
                // item master, services from the fixed list.
                // Which of the two forms this link opens. The vendor sees only
                // the sections their form collects.
                kycType: form.kycType,
                kycTypeLabel: form.label,
                departmentLabel: form.departmentLabel,
                servicesLabel: form.servicesLabel,
                collectsMaterials: form.collectsMaterials,
                collectsServices: form.collectsServices,
                collectsVehicles: form.collectsVehicles,
                numberOfVehicles: vendor.numberOfVehicles ?? '',
                // Optional statutory details, pre-filled if already recorded
                esiNumber: vendor.esiNumber || '',
                pfNumber: vendor.pfNumber || '',
                shopEstablishmentNumber: vendor.shopEstablishmentNumber || '',
                iecCode: vendor.iecCode || '',
                companySize: vendor.companySize || '',
                // Many states, each with optional cities
                serviceLocations: (vendor.serviceLocations || []).map((l) => ({
                    state: l.state, cities: [...(l.cities || [])],
                })),
                // Legacy single value, so an older record still pre-fills
                serviceLocation: vendor.serviceLocation || '',
                otherStateGst: (vendor.otherStateGst || []).map((g) => ({
                    state: g.state, gstNumber: g.gstNumber,
                })),
                // Dropdown sources for the new fields
                stateOptions: INDIAN_STATES,
                // Offered first in the Service Locations dropdown only — it is
                // not a state, so it is not part of stateOptions (which also
                // feeds the other-state GST dropdown)
                allIndiaOption: ALL_INDIA,
                // City suggestions per state. The vendor may type one that is
                // not listed, so this is a convenience, not a constraint.
                citiesByState: CITIES_BY_STATE,
                companySizeOptions: COMPANY_SIZES,
                // Materials only reach the Purchase form, services only the
                // Operations form — no point sending a list the form hides.
                materialOptions: form.collectsMaterials ? await materialOptions() : [],
                serviceOptions: form.collectsServices ? OTHER_SERVICES : [],
                urpValue: URP_VALUE,
                expiresAt: vendor.kycTokenExpiresAt,
                // Everything the form needs to render itself and validate locally.
                // The form REPLACES its built-in list with this one, so every
                // conditional flag has to travel — a flag omitted here is a rule
                // the vendor's browser cannot apply.
                documents: documentsForType(form.kycType).map(
                    ({ field, label, required, requiresGst, optionalWhenUrp, isTemplate, acceptsWord }) => ({
                        field, label, required,
                        requiresGst: !!requiresGst,
                        optionalWhenUrp: !!optionalWhenUrp,
                        // A template slot is presented as download -> fill -> upload
                        isTemplate: !!isTemplate,
                        acceptsWord: !!acceptsWord,
                        allowedExtensions: allowedExtensionsFor(field),
                        allowedLabel: allowedLabelFor(field),
                    })),
                limits: {
                    maxFileMB: MAX_FILE_MB,
                    allowedLabel: ALLOWED_LABEL,
                    allowedExtensions: ALLOWED_EXTENSIONS,
                },
                uploadsEnabled: isConfigured,
                // Present only on a Correction KYC Link
                ...(correction ? correctionPayload(vendor, correction) : {}),
            },
        });
    } catch (error) {
        console.error('Get KYC form error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

const ALREADY_SUBMITTED_MSG =
    'This KYC form has already been submitted. Contact your OmTrax representative if you need to change anything.';

// A failed document upload: name the documents, and list them for the form
const uploadFailed = (res, err) => res.status(502).json({
    success: false,
    message: err.message,
    failedDocuments: err.failedDocuments || [],
});

/**
 * Upload the submission's files to Cloudinary, logging the outcome with
 * Cloudinary's own reason for any failure. Throws what uploadKycDocuments throws.
 */
const storeDocuments = async (req, files, vendorId) => {
    if (!files.length) return [];
    const t = Date.now();
    try {
        const uploaded = await kycService.uploadKycDocuments(files, vendorId);
        kycLog.info(req, 'stored in Cloudinary', {
            files: uploaded.length, bytes: uploaded.reduce((n, d) => n + (d.bytes || 0), 0), ms: Date.now() - t,
        });
        return uploaded;
    } catch (err) {
        kycLog.error(req, 'Cloudinary upload FAILED — nothing saved, stored files removed', err, {
            ms: Date.now() - t, filesSent: files.length, storedThenRemoved: err.stored || 0,
        });
        throw err;
    }
};

const RECORD_CHANGED_MSG =
    'Your KYC record was updated by our team while you were submitting, so nothing was saved. Please submit the form again.';

/**
 * Save a submission only if its link is still open, so two submissions of the
 * same link — a double click, or the vendor retrying while the first attempt is
 * still being processed — can never both be recorded. Whatever THIS request
 * uploaded is removed from Cloudinary when its save does not go through, so a
 * failed or losing submission leaves no files behind.
 *
 * @param {Object} openFilter the state the record must still be in
 * @returns {Promise<'saved'|'already_submitted'|'record_changed'>}
 */
const saveIfStillOpen = async (req, vendor, openFilter, uploaded) => {
    const open = { _id: vendor._id, kycToken: vendor.kycToken, ...openFilter };
    vendor.$where = { kycToken: vendor.kycToken, ...openFilter };
    const t = Date.now();
    // Documents uploaded in pieces are no longer needed once the link is used.
    // Best-effort: anything left behind expires on its own.
    const releasePieces = () => kycService.clearStaged(vendor._id).catch((e) => kycLog.error(req, 'could not remove uploaded pieces', e));
    try {
        await vendor.save();
        kycLog.info(req, 'saved to MongoDB', { vendor: String(vendor._id), documents: (vendor.kycDocuments || []).length, ms: Date.now() - t });
        await releasePieces();
        return 'saved';
    } catch (err) {
        await Promise.all(uploaded.map((d) => destroy(d).catch(() => false)));
        // The record no longer matched what this request loaded. Mongoose
        // reports that as a VersionError when the save also checks the version
        // (it rewrites whole arrays), else as DocumentNotFoundError. Either way,
        // look again: used link -> already submitted; still open -> someone
        // else edited the record meanwhile, and the vendor just submits again.
        if (err.name === 'DocumentNotFoundError' || err.name === 'VersionError') {
            const outcome = (await Vendor.exists(open)) ? 'record_changed' : 'already_submitted';
            kycLog.info(req, `not saved: ${outcome} — this attempt's ${uploaded.length} file(s) removed`, { mongo: err.name, ms: Date.now() - t });
            if (outcome === 'already_submitted') await releasePieces();
            return outcome;
        }
        kycLog.error(req, `MongoDB save FAILED — this attempt's ${uploaded.length} file(s) removed`, err, { ms: Date.now() - t });
        throw err;
    }
};

// The answer for a submission that saveIfStillOpen did not save
const notSaved = (res, outcome) => res.status(409).json(outcome === 'already_submitted'
    ? { success: false, message: ALREADY_SUBMITTED_MSG, status: 'already_submitted' }
    : { success: false, message: RECORD_CHANGED_MSG, status: 'record_changed' });

/**
 * The vendor resubmits the details and documents selected for correction.
 * Updates the SAME vendor record, then returns it to Finance's review queue.
 */
const submitCorrection = async (req, res, vendor, round, files) => {
    const body = req.body || {};
    const parsed = kycService.validateCorrection(body, files, vendor, round);
    if (parsed.problems.length) {
        kycLog.info(req, 'validation failed', { problems: parsed.problems });
        return res.status(400).json({
            success: false,
            message: 'Please correct the highlighted fields',
            errors: parsed.problems,
        });
    }

    if (files.length && !isConfigured) {
        kycLog.error(req, 'Cloudinary is not configured on this server (CLOUDINARY_* missing)');
        return res.status(503).json({
            success: false,
            message: 'Document upload is temporarily unavailable. Please try again later or contact your OmTrax representative.',
        });
    }

    let uploaded;
    try {
        uploaded = await storeDocuments(req, files, vendor._id);
    } catch (err) {
        return uploadFailed(res, err);
    }

    const { replaced } = kycService.applyCorrection(vendor, body, parsed, uploaded, round);
    const outcome = await saveIfStillOpen(req, vendor, { kycStatus: 'correction_sent', kycLinkType: 'correction' }, uploaded);
    if (outcome !== 'saved') return notSaved(res, outcome);

    // The superseded files are removed only now that nothing refers to them.
    // Best-effort: a Cloudinary failure never undoes the vendor's submission.
    await Promise.all(replaced.map((d) => destroy(d).catch(() => false)));

    const corrected = parsed.selected.map((f) => f.label).join(', ');
    // Same notification Finance already gets for a submission, marked as a correction
    await notifyRoles(FINANCE_ROLES, {
        type: 'vendor_kyc_submitted',
        vendor: vendor._id,
        companyName: vendor.companyName || vendor.vendorName,
        salesPersonName: vendor.contactPerson || vendor.vendorName,
        remark: `Correction resubmitted (round ${round.round}) • ${formConfig(vendor.kycType).label} • ${corrected}`,
        department: 'finance',
    });
    try {
        await Notification.create({
            type: 'vendor_kyc_submitted',
            vendor: vendor._id,
            companyName: vendor.companyName || vendor.vendorName,
            salesPersonName: vendor.contactPerson || vendor.vendorName,
            remark: 'Correction resubmitted — awaiting Finance review',
            forRole: 'admin',
            department: 'finance',
        });
    } catch (err) {
        console.error('KYC admin notification failed:', err.message);
    }

    return res.status(200).json({
        success: true,
        message: 'Thank you — your corrected details have been submitted and are now with our Finance team for review.',
        data: {
            vendorName: vendor.vendorName,
            submittedAt: vendor.kycSubmittedAt,
            correction: true,
            corrected: parsed.selected.map((f) => f.label),
            documents: uploaded.length,
        },
    });
};

// @desc    Receive one piece of a document. The hosting does not pass on
//          requests of 128 KiB or more, so the form uploads each document in
//          pieces and then submits the form naming the uploads.
// @route   POST /api/kyc/:token/chunk
// @access  Public (multipart/form-data: `chunk` + uploadId, field, fileName,
//          mimeType, size, chunks, index)
exports.receiveChunk = async (req, res) => {
    try {
        const { vendor, error, reason } = await kycService.resolveToken(req.params.token);
        if (error) {
            kycLog.info(req, 'document piece refused: link', { reason });
            return res.status(reason === 'already_submitted' ? 409 : 410).json({ success: false, message: error, status: reason });
        }
        const result = await kycService.stageChunk(vendor, req.body || {}, req.file);
        if (result.problem) {
            kycLog.info(req, 'document piece refused', { field: (req.body || {}).field, problem: result.problem });
            return res.status(400).json({ success: false, message: result.problem });
        }
        if (result.finishedHere) {
            kycLog.info(req, 'document received', { vendor: String(vendor._id), field: result.field, bytes: result.size, pieces: result.chunks });
        }
        return res.status(200).json({ success: true, data: { complete: result.complete } });
    } catch (error) {
        kycLog.error(req, 'document piece FAILED', error);
        return res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};

// @desc    Vendor submits their KYC details, materials and documents
// @route   POST /api/kyc/:token
// @access  Public (multipart/form-data)
exports.submitKyc = async (req, res) => {
    let stage = 'reading the request';
    try {
        const direct = req.files || [];
        kycLog.info(req, 'parsed', {
            files: direct.map((f) => `${f.fieldname}:${f.size}`),
            uploadedInPieces: (String((req.body && req.body.uploads) || '').match(/uploadId/g) || []).length,
            fields: Object.keys(req.body || {}).length,
        });

        stage = 'checking the link';
        const { vendor, error, reason, correction } = await kycService.resolveToken(req.params.token);
        if (error) {
            kycLog.info(req, 'link refused', { reason });
            // `status` lets the form tell "already received" from a dead link
            return res.status(reason === 'already_submitted' ? 409 : 410).json({ success: false, message: error, status: reason });
        }
        kycLog.info(req, 'link ok', {
            vendor: String(vendor._id), kycType: vendor.kycType || 'purchase', mode: correction ? `correction round ${correction.round}` : 'standard',
        });

        // Documents the form uploaded in pieces (see KYC_CHUNK_BYTES): put them
        // back together. From here on they are handled exactly like files that
        // arrived in this request.
        stage = 'reassembling the uploaded documents';
        const staged = await kycService.loadStagedFiles(vendor._id, req.body && req.body.uploads);
        if (req.body) delete req.body.uploads;
        if (staged.problems.length) {
            kycLog.info(req, 'uploaded documents incomplete', { problems: staged.problems });
            return res.status(400).json({
                success: false,
                message: 'Some documents did not finish uploading',
                errors: staged.problems,
                status: 'upload_incomplete',
            });
        }
        if (staged.files.length) kycLog.info(req, 'documents reassembled', { files: staged.files.map((f) => `${f.fieldname}:${f.size}`) });
        const files = [...direct, ...staged.files];
        stage = correction ? 'correction submission' : 'submission';

        // A Correction KYC Link resubmits only what was selected for correction.
        // Awaited so a failure inside it reaches the catch below and the vendor
        // gets an answer instead of a request that never completes.
        if (correction) return await submitCorrection(req, res, vendor, correction, files);

        // --- Validate everything before touching Cloudinary or Mongo ---
        // The form type comes from the vendor's own record, never from the
        // request body — a caller cannot switch workflows to dodge a rule.
        const { problems, materials, services, otherStateGst, serviceLocations } =
            kycService.validateSubmission(req.body || {}, files, vendor.kycType);
        if (problems.length) {
            kycLog.info(req, 'validation failed', { problems });
            return res.status(400).json({
                success: false,
                message: 'Please correct the highlighted fields',
                errors: problems,
            });
        }

        if (files.length && !isConfigured) {
            kycLog.error(req, 'Cloudinary is not configured on this server (CLOUDINARY_* missing)');
            return res.status(503).json({
                success: false,
                message: 'Document upload is temporarily unavailable. Please try again later or contact your OmTrax representative.',
            });
        }

        // --- Upload, then persist ---
        let uploaded;
        try {
            stage = 'uploading to Cloudinary';
            uploaded = await storeDocuments(req, files, vendor._id);
        } catch (err) {
            return uploadFailed(res, err);
        }

        stage = 'saving to MongoDB';
        kycService.applySubmission(vendor, req.body, materials, uploaded, services, otherStateGst, serviceLocations);
        const outcome = await saveIfStillOpen(req, vendor, { kycStatus: { $in: ['sent', 'not_sent'] } }, uploaded);
        if (outcome !== 'saved') return notSaved(res, outcome);

        // --- Notify Finance that a submission is waiting ---
        await notifyRoles(FINANCE_ROLES, {
            type: 'vendor_kyc_submitted',
            vendor: vendor._id,
            companyName: vendor.companyName || vendor.vendorName,
            salesPersonName: vendor.contactPerson || vendor.vendorName,
            // Lead with the workflow so Finance can tell the two apart at a glance
            remark: `${formConfig(vendor.kycType).label} • Source: ${vendor.kycSource || 'purchase'} • ${uploaded.length} document(s) • ${materials.length} material(s), ${services.length} service(s)`,
            department: 'finance',
        });
        // Mirror to admins so nothing is missed if no Finance user exists yet
        try {
            await Notification.create({
                type: 'vendor_kyc_submitted',
                vendor: vendor._id,
                companyName: vendor.companyName || vendor.vendorName,
                salesPersonName: vendor.contactPerson || vendor.vendorName,
                remark: 'Awaiting Finance approval',
                forRole: 'admin',
                department: 'finance',
            });
        } catch (err) {
            console.error('KYC admin notification failed:', err.message);
        }

        res.status(200).json({
            success: true,
            message: 'Thank you — your KYC details have been submitted and are now with our Finance team for review.',
            data: {
                vendorName: vendor.vendorName,
                submittedAt: vendor.kycSubmittedAt,
                documents: uploaded.length,
                materials: materials.length,
                services: services.length,
            },
        });
    } catch (error) {
        kycLog.error(req, `FAILED while ${stage}`, error);
        console.error('Submit KYC error:', error);
        res.status(500).json({ success: false, message: 'Server error', error: error.message });
    }
};
