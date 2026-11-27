/**
 * Vendor KYC domain service.
 *
 * Holds the KYC business logic so the controllers stay thin: token resolution,
 * document upload orchestration, and applying a submission to a vendor record.
 */

const Vendor = require('../models/Vendor');
const KycUploadChunk = require('../models/KycUploadChunk');
const { uploadBuffer, signedUrlFor, destroy, isConfigured, NOT_CONFIGURED_MSG } = require('./cloudinaryService');
const { isAcceptedFile, formatRefusal } = require('../middleware/upload');
const {
    validateKycFields, validateKycFieldsFor, parseMaterials, parseServices, parseOtherStateGst,
    parseServiceLocations, validateRequiredDocuments, validateFiles, clean,
} = require('../validators/kycValidator');
const {
    DOC_FIELD_TO_TYPE, DOC_TYPE_LABELS, formConfig, VEHICLE_SERVICE,
    correctionFieldsFor, isUrp,
    MAX_FILE_BYTES, MAX_FILE_MB, MAX_FILES, KYC_CHUNK_BYTES,
} = require('../constants/kycConstants');

/**
 * The correction a Correction KYC Link opens, or null for a full KYC link.
 * A correction link is live only while its round is waiting on the vendor.
 */
const activeCorrection = (vendor) => {
    if (vendor.kycLinkType !== 'correction' || vendor.kycStatus !== 'correction_sent') return null;
    const round = vendor.openCorrection();
    return round && round.status === 'link_generated' ? round : null;
};

/**
 * Look up the vendor behind a KYC token and decide whether the form is usable.
 * @returns {{ vendor?, error?, reason?, correction? }}
 *          `correction` is set when the token is a Correction KYC Link
 */
const resolveToken = async (token) => {
    if (!token || !/^[a-f0-9]{64}$/i.test(token)) {
        return { error: 'This KYC link is not valid.', reason: 'invalid' };
    }

    const vendor = await Vendor.findOne({ kycToken: token, isActive: true });
    if (!vendor) {
        return { error: 'This KYC link is not valid or has been withdrawn.', reason: 'invalid' };
    }

    if (vendor.kycTokenExpiresAt && vendor.kycTokenExpiresAt < new Date()) {
        return {
            vendor,
            error: 'This KYC link has expired. Please ask your contact for a new one.',
            reason: 'expired',
        };
    }

    // A Correction KYC Link opens the correction it was generated for, and
    // nothing else
    const correction = activeCorrection(vendor);
    if (correction) return { vendor, correction };

    if (vendor.kycLinkType === 'correction' || !['sent', 'not_sent'].includes(vendor.kycStatus)) {
        return {
            vendor,
            error: 'This KYC form has already been submitted. Contact your OmTrax representative if you need to change anything.',
            reason: 'already_submitted',
        };
    }

    return { vendor };
};

/**
 * The selected correction choices of a round, resolved against the form the
 * vendor filled in. Unknown keys (none should exist — they are checked when the
 * link is generated) are dropped.
 */
const selectedCorrectionFields = (vendor, round) => {
    const wanted = new Set(round?.fields || []);
    return correctionFieldsFor(vendor.kycType).filter((f) => wanted.has(f.key));
};

/**
 * Validate a correction submission. Only the details and documents selected for
 * this correction are read; every other field in the request is ignored, so a
 * correction can never change anything it was not generated for.
 *
 * Every selected document must be uploaded — it is being replaced or supplied.
 * The GST certificate is the one exception, and only when the GST value in
 * force (corrected, or as already on record) is URP.
 *
 * @returns {{ problems, selected, materials, services, otherStateGst, serviceLocations }}
 */
const validateCorrection = (body, files, vendor, round) => {
    const config = formConfig(vendor.kycType);
    const selected = selectedCorrectionFields(vendor, round);
    const keys = new Set(selected.map((f) => f.key));
    const fields = selected.filter((f) => f.type === 'field');
    const docs = selected.filter((f) => f.type === 'document');

    const problems = validateKycFieldsFor(body, fields.flatMap((f) => f.bodyFields));

    // --- Documents: format and size as usual, but only the selected slots ---
    problems.push(...validateFiles(files, config.kycType));
    const docKeys = new Set(docs.map((d) => d.key));
    files.forEach((file) => {
        if (DOC_FIELD_TO_TYPE[file.fieldname] && !docKeys.has(file.fieldname)) {
            problems.push(`"${file.fieldname}" is not part of this correction.`);
        }
    });
    const effectiveGst = keys.has('gstNumber') ? body.gstNumber : vendor.gstNumber;
    const supplied = new Set(files.map((f) => f.fieldname));
    docs
        .filter((d) => !(d.requiresGst && isUrp(effectiveGst)))
        .forEach((d) => {
            if (!supplied.has(d.key)) problems.push(`${d.label} is required`);
        });

    // --- Lists ---
    const out = { materials: null, services: null, otherStateGst: null, serviceLocations: null };
    if (keys.has('materials')) {
        const { materials, problems: p } = parseMaterials(body.materials);
        out.materials = materials;
        problems.push(...(materials.length ? p : ['Select at least one material you supply']));
    }
    if (keys.has('services')) {
        const { services, problems: p } = parseServices(body.services);
        out.services = services;
        problems.push(...p);
        if (!services.length) problems.push('Select at least one service you provide');
    }
    if (keys.has('otherStateGst')) {
        const { otherStateGst, problems: p } = parseOtherStateGst(body.otherStateGst);
        out.otherStateGst = otherStateGst;
        problems.push(...p);
    }
    if (keys.has('serviceLocations')) {
        const { serviceLocations, problems: p } = parseServiceLocations(body.serviceLocations);
        out.serviceLocations = serviceLocations;
        problems.push(...p);
        if (!serviceLocations.length) problems.push('Add at least one Service Location (State / UT)');
    }

    return { problems, selected, ...out };
};

/**
 * Apply a validated correction to the SAME vendor record (does not save).
 * Only the selected details are overwritten; each selected document replaces
 * the one on record of the same type. The replaced documents are returned so
 * the caller can remove them from Cloudinary once the save has succeeded.
 *
 * @returns {{ replaced: Array }} the superseded document sub-documents
 */
const applyCorrection = (vendor, body, parsed, uploadedDocs, round) => {
    const config = formConfig(vendor.kycType);
    const { selected } = parsed;
    const keys = new Set(selected.map((f) => f.key));
    const bodyFields = selected.filter((f) => f.type === 'field').flatMap((f) => f.bodyFields);

    bodyFields.forEach((f) => {
        if (f === 'numberOfVehicles') return;              // handled with services below
        vendor[f] = clean(body[f]);
    });
    if (bodyFields.includes('gstNumber')) vendor.gstNumber = clean(body.gstNumber).toUpperCase();
    if (bodyFields.includes('panNumber')) vendor.panNumber = clean(body.panNumber).toUpperCase();
    if (bodyFields.includes('ifscCode')) vendor.ifscCode = clean(body.ifscCode).toUpperCase();
    if (bodyFields.includes('phone')) vendor.phone = clean(body.phone).replace(/\D/g, '');
    if (bodyFields.includes('vendorName')) vendor.nameIsPlaceholder = false;

    // Same "do you have one?" rule as the full form
    const saidNo = (v) => v === false || ['false', '0', 'no', 'off'].includes(String(v ?? '').trim().toLowerCase());
    if (keys.has('shopEstablishment') && body.hasShopEstablishment !== undefined && saidNo(body.hasShopEstablishment)) {
        vendor.shopEstablishmentNumber = '';
    }

    // Lists are replaced wholesale, exactly as the full form does
    if (parsed.materials) vendor.materials = parsed.materials;
    if (parsed.otherStateGst) vendor.otherStateGst = parsed.otherStateGst;
    if (parsed.serviceLocations) vendor.serviceLocations = parsed.serviceLocations;
    if (parsed.services) {
        vendor.services = parsed.services;
        if (config.collectsVehicles) {
            const transports = parsed.services.some((sv) => sv.serviceName === VEHICLE_SERVICE);
            if (!transports) vendor.numberOfVehicles = undefined;
            else if (clean(body.numberOfVehicles)) vendor.numberOfVehicles = Number(clean(body.numberOfVehicles));
        }
    }

    // Each corrected upload replaces the document of the same type
    const replacedTypes = new Set(uploadedDocs.map((d) => d.docType));
    const replaced = (vendor.kycDocuments || []).filter((d) => replacedTypes.has(d.docType));
    if (replaced.length) {
        vendor.kycDocuments = vendor.kycDocuments.filter((d) => !replacedTypes.has(d.docType));
    }
    if (uploadedDocs.length) vendor.kycDocuments.push(...uploadedDocs);

    const now = new Date();
    round.status = 'submitted';
    round.submittedAt = now;
    round.replacedDocuments = replaced.map((d) => ({
        docType: d.docType, originalName: d.originalName, uploadedAt: d.uploadedAt,
    }));

    // Back into Finance's normal review queue
    vendor.kycStatus = 'submitted';
    vendor.kycSubmittedAt = now;
    vendor.kycHistory.push({
        action: 'correction_submitted',
        at: now,
        byName: vendor.contactPerson || vendor.vendorName,
        byRole: 'vendor',
        fromStatus: 'correction_sent',
        toStatus: 'submitted',
        remarks: `Correction round ${round.round}: ${selected.map((f) => f.label).join(', ')}`,
    });

    return { replaced };
};

/**
 * Upload every validated file to Cloudinary and return the document sub-documents.
 *
 * Uploads run in PARALLEL rather than one after another. Measured against a live
 * Cloudinary account with five 180 KB files this is roughly 1.3x faster — the
 * gain is modest because the uplink saturates, but it removes the per-file
 * round-trip stacking that hurt most when several large documents were attached.
 *
 * If any file fails, the ones that already succeeded are deleted before throwing,
 * so a failed submission never leaves orphaned assets in Cloudinary.
 */
const uploadKycDocuments = async (files, vendorId) => {
    if (!files.length) return [];
    if (!isConfigured) throw new Error(NOT_CONFIGURED_MSG);

    const stamp = Date.now();

    const settled = await Promise.all(
        files.map(async (file, i) => {
            try {
                const result = await uploadBuffer(file.buffer, {
                    publicId: `vendor_${vendorId}_${file.fieldname}_${stamp}_${i}`,
                    originalName: file.originalname,
                    mimetype: file.mimetype,
                });
                return {
                    ok: true,
                    doc: {
                        docType: DOC_FIELD_TO_TYPE[file.fieldname] || 'other',
                        originalName: file.originalname,
                        mimeType: file.mimetype,
                        format: result.format,
                        bytes: result.bytes ?? file.size,
                        url: result.url,
                        publicId: result.publicId,
                        resourceType: result.resourceType,
                        uploadedAt: new Date(),
                    },
                };
            } catch (err) {
                console.error(`KYC upload failed for ${file.fieldname} "${file.originalname}":`, err.message);
                return { ok: false, field: file.fieldname, name: file.originalname, bytes: file.size, reason: err.message, httpCode: err.httpCode };
            }
        })
    );

    const failures = settled.filter((r) => !r.ok);
    if (failures.length) {
        // Roll back the successful uploads so nothing is left stranded
        await Promise.all(
            settled.filter((r) => r.ok).map((r) => destroy(r.doc).catch(() => false))
        );
        // Name each failed document the way the vendor knows it — by the
        // slot it was uploaded in, then the file — so they know what to retry
        const failedDocuments = failures.map((f) => ({
            field: f.field,
            label: DOC_TYPE_LABELS[DOC_FIELD_TO_TYPE[f.field]] || 'Document',
            fileName: f.name,
        }));
        const names = failedDocuments.map((d) => `${d.label} ("${d.fileName}")`).join(', ');
        // This step runs between our server and the document store, after the
        // vendor's upload has already arrived — it is not their connection
        const timedOut = failures.some((f) => /timed out/i.test(f.reason || ''));
        const error = new Error(
            timedOut
                ? `Storing ${names} took too long on our side. Nothing has been saved — please submit again.`
                : `Could not store ${names}. Nothing has been saved — please submit again.`
        );
        error.failedDocuments = failedDocuments;
        // For the server log only: Cloudinary's own reason for each failure
        error.failures = failures.map((f) => ({ field: f.field, bytes: f.bytes, reason: f.reason, httpCode: f.httpCode }));
        error.stored = settled.length - failures.length;
        throw error;
    }

    return settled.map((r) => r.doc);
};

// Fields the vendor may write through the public form. Deliberately excludes
// anything that would let them influence their own approval.
const VENDOR_WRITABLE = [
    'vendorName', 'companyName', 'contactPerson', 'email', 'phone',
    'address', 'city', 'state', 'pincode',
    'gstNumber', 'panNumber',
    'bankName', 'accountHolderName', 'accountNumber', 'ifscCode',
    'kycAdditionalInfo',
    // Optional statutory details, collected on both forms.
    // `iecCode` is no longer collected; the schema keeps existing values.
    'esiNumber', 'pfNumber', 'shopEstablishmentNumber',
    'companySize', 'serviceLocation',
];

/**
 * Validate a whole submission without touching the database.
 *
 * The two forms collect different things, so what counts as "tell us what you
 * supply" differs: Purchase asks for materials, Operations for services. A list
 * the form does not collect is ignored rather than rejected, so a stray field
 * from an old client cannot block a submission.
 *
 * @returns {{ problems: string[], materials: Array, services: Array, otherStateGst: Array }}
 */
const validateSubmission = (body, files, kycType) => {
    const config = formConfig(kycType);

    const problems = [
        ...validateKycFields(body),
        ...validateFiles(files, config.kycType),
        // Enforced here as well as in the browser, so a direct API call cannot
        // skip a mandatory document.
        ...validateRequiredDocuments(body, files, config.kycType),
    ];

    const { materials, problems: materialProblems } = parseMaterials(body.materials);
    const { services, problems: serviceProblems } = parseServices(body.services);
    const { otherStateGst, problems: gstProblems } = parseOtherStateGst(body.otherStateGst);
    const { serviceLocations, problems: locationProblems } = parseServiceLocations(body.serviceLocations);

    // Only keep what this form actually collects
    const keptMaterials = config.collectsMaterials ? materials : [];
    const keptServices = config.collectsServices ? services : [];

    if (config.collectsMaterials && config.collectsServices) {
        if (!keptMaterials.length && !keptServices.length) {
            problems.push('Select at least one material or service you provide');
        }
    } else if (config.collectsMaterials && !keptMaterials.length) {
        problems.push('Select at least one material you supply');
    } else if (config.collectsServices && !keptServices.length) {
        problems.push('Select at least one service you provide');
    }

    // At least one state must be named on both forms. Cities stay optional —
    // a vendor covering a whole state names no city.
    if (!serviceLocations.length) {
        problems.push('Add at least one Service Location (State / UT)');
    }

    return {
        // The parsers complain when their own list is empty; whether that is
        // actually a problem depends on the form, and is decided above.
        problems: [
            ...problems,
            ...(config.collectsMaterials ? materialProblems.filter((m) => !/at least one material/i.test(m)) : []),
            ...(config.collectsServices ? serviceProblems.filter((m) => !/at least one service/i.test(m)) : []),
            ...gstProblems,
            ...locationProblems,
        ],
        materials: keptMaterials,
        services: keptServices,
        otherStateGst,
        serviceLocations,
    };
};

/**
 * Apply a validated submission to the vendor document (does not save).
 */
const applySubmission = (vendor, body, materials, uploadedDocs, services = [], otherStateGst = [], serviceLocations = []) => {
    const config = formConfig(vendor.kycType);

    VENDOR_WRITABLE.forEach((f) => {
        if (body[f] !== undefined) vendor[f] = clean(body[f]);
    });

    // The vendor supplied their real name, so the internal placeholder is done
    if (clean(body.vendorName)) vendor.nameIsPlaceholder = false;

    vendor.gstNumber = clean(body.gstNumber).toUpperCase();
    vendor.panNumber = clean(body.panNumber).toUpperCase();
    if (body.ifscCode) vendor.ifscCode = clean(body.ifscCode).toUpperCase();
    vendor.phone = clean(body.phone).replace(/\D/g, '');

    // Replace wholesale — the form is the source of truth
    vendor.materials = materials;
    vendor.services = services;
    vendor.otherStateGst = otherStateGst;
    // Many states, each with optional cities. Replaced wholesale — the form is
    // the source of truth. The legacy single-value serviceLocation is left as
    // it was so an older record keeps the value it already had.
    vendor.serviceLocations = serviceLocations;

    // Operations only, and only when the vendor actually offers Transportation
    // — the field is hidden otherwise, so a stale value must not be kept.
    // Left untouched on a Purchase submission, where the field does not exist.
    if (config.collectsVehicles) {
        const transports = services.some((sv) => sv.serviceName === VEHICLE_SERVICE);
        if (!transports) vendor.numberOfVehicles = undefined;
        else if (clean(body.numberOfVehicles)) {
            vendor.numberOfVehicles = Number(clean(body.numberOfVehicles));
        }
    }

    // PF and ESI sit behind "do you have one?" checkboxes. When the vendor says
    // no, the number is cleared here rather than trusted from the body — a
    // direct API call cannot answer "no" and still store a number.
    const saidNo = (v) => v === false || ['false', '0', 'no', 'off'].includes(String(v ?? '').trim().toLowerCase());
    // PF and ESI are now collected as documents; these two only matter for a
    // client still sending the old numeric fields.
    if (body.hasPfNumber !== undefined && saidNo(body.hasPfNumber)) vendor.pfNumber = '';
    if (body.hasEsiNumber !== undefined && saidNo(body.hasEsiNumber)) vendor.esiNumber = '';
    // Shop Establishment and IEC sit behind their own "do you have one?" boxes
    if (body.hasShopEstablishment !== undefined && saidNo(body.hasShopEstablishment)) {
        vendor.shopEstablishmentNumber = '';
    }

    if (uploadedDocs.length) vendor.kycDocuments.push(...uploadedDocs);

    vendor.kycStatus = 'submitted';
    vendor.kycSubmittedAt = new Date();
    vendor.kycHistory.push({
        action: 'submitted',
        at: new Date(),
        byName: vendor.contactPerson || vendor.vendorName,
        byRole: 'vendor',
        fromStatus: 'sent',
        toStatus: 'submitted',
        remarks: `${uploadedDocs.length} document(s), ${materials.length} material(s), ${services.length} service(s)`,
    });

    return vendor;
};

// --- Documents uploaded in pieces ----------------------------------------------
//
// The hosting does not pass on request bodies of 128 KiB or more, so the form
// uploads each document in pieces of KYC_CHUNK_BYTES, then submits the form
// naming the uploads. The pieces are reassembled into exactly what multer would
// have produced, and from there the submission takes the usual path.

const UPLOAD_ID = /^[A-Za-z0-9]{8,40}$/;
// Cap on what one KYC link can hold at a time: three full submissions' worth
const MAX_STAGED_PIECES = 3 * MAX_FILES * Math.ceil(MAX_FILE_BYTES / KYC_CHUNK_BYTES);

const docLabel = (field) => DOC_TYPE_LABELS[DOC_FIELD_TO_TYPE[field]] || 'Document';

/**
 * Store one piece of a document. Each piece is checked on its own: the slot,
 * the file's format and size, and that the piece is exactly the size its
 * position implies — so the reassembled file is complete and in order.
 *
 * @param piece multer's file object for the `chunk` part
 * @returns {Promise<{problem?: string, complete?: boolean}>}
 */
const stageChunk = async (vendor, body, piece) => {
    const field = String(body.field || '');
    const fileName = String(body.fileName || '').slice(0, 200);
    const mimeType = String(body.mimeType || '');
    const uploadId = String(body.uploadId || '');
    const size = Number(body.size);
    const chunks = Number(body.chunks);
    const index = Number(body.index);

    if (!UPLOAD_ID.test(uploadId)) return { problem: 'This upload could not be identified. Please submit again.' };
    if (!DOC_FIELD_TO_TYPE[field]) return { problem: `"${field}" is not a document on this form.` };
    if (!isAcceptedFile(field, fileName, mimeType)) return { problem: formatRefusal(field, fileName) };
    if (!Number.isInteger(size) || size < 1 || size > MAX_FILE_BYTES) {
        return { problem: `${docLabel(field)}: each document must be under ${MAX_FILE_MB} MB.` };
    }
    const expected = Math.ceil(size / KYC_CHUNK_BYTES);
    const length = index < expected - 1 ? KYC_CHUNK_BYTES : size - KYC_CHUNK_BYTES * (expected - 1);
    if (chunks !== expected || !Number.isInteger(index) || index < 0 || index >= chunks || !piece || piece.size !== length) {
        return { problem: 'Part of a document arrived damaged. Please submit again.' };
    }

    const filter = { vendor: vendor._id, uploadId, index };
    const isNew = !(await KycUploadChunk.exists(filter));
    if (isNew && (await KycUploadChunk.countDocuments({ vendor: vendor._id })) >= MAX_STAGED_PIECES) {
        return { problem: 'Too many documents have been uploaded for this form. Please contact your OmTrax representative.' };
    }
    const update = { $set: { field, fileName, mimeType, size, chunks, data: piece.buffer, createdAt: new Date() } };
    try {
        await KycUploadChunk.updateOne(filter, update, { upsert: true });
    } catch (err) {
        // The same piece arriving twice at once: the second write now matches
        if (err.code !== 11000) throw err;
        await KycUploadChunk.updateOne(filter, update);
    }
    const held = await KycUploadChunk.countDocuments({ vendor: vendor._id, uploadId });
    if (held !== chunks) return { complete: false };
    // Pieces arrive in parallel, so several requests can find the document
    // complete; an atomic claim on piece 0 lets exactly one of them report it
    const claim = await KycUploadChunk.updateOne(
        { vendor: vendor._id, uploadId, index: 0, reported: { $ne: true } },
        { $set: { reported: true } }
    );
    return { complete: true, finishedHere: claim.modifiedCount === 1, field, size, chunks };
};

/**
 * Reassemble the documents a submission names (its `uploads` field, JSON:
 * [{ uploadId }]) into multer-style file objects. Only this vendor's pieces are
 * looked at, and the file details come from what was stored, not the request.
 *
 * @returns {Promise<{files: Array, problems: string[]}>}
 */
const loadStagedFiles = async (vendorId, raw) => {
    if (raw === undefined || raw === null || raw === '') return { files: [], problems: [] };
    let list;
    try { list = JSON.parse(raw); } catch { list = null; }
    const ids = Array.isArray(list) ? list.map((u) => String((u && u.uploadId) || '')) : [];
    if (!Array.isArray(list) || list.length > MAX_FILES || ids.some((id) => !UPLOAD_ID.test(id)) || new Set(ids).size !== ids.length) {
        return { files: [], problems: ['The uploaded documents could not be matched to this form. Please submit again.'] };
    }

    const pieces = await KycUploadChunk.find({ vendor: vendorId, uploadId: { $in: ids } }).sort({ uploadId: 1, index: 1 }).lean();
    const byUpload = new Map(ids.map((id) => [id, []]));
    pieces.forEach((p) => byUpload.get(p.uploadId).push(p));

    const files = [];
    const problems = [];
    list.forEach((u, n) => {
        const group = byUpload.get(ids[n]);
        const first = group[0];
        const intact = first && group.length === first.chunks && group.every((p, i) => (
            p.index === i && p.size === first.size && p.field === first.field
            && p.fileName === first.fileName && p.mimeType === first.mimeType
        ));
        const buffer = intact ? Buffer.concat(group.map((p) => Buffer.from(p.data.buffer || p.data))) : null;
        if (!buffer || buffer.length !== first.size) {
            const name = (first && first.fileName) || String(u.fileName || 'a document');
            problems.push(`${docLabel((first && first.field) || u.field)} ("${name}") did not finish uploading. Please submit again.`);
            return;
        }
        files.push({ fieldname: first.field, originalname: first.fileName, mimetype: first.mimeType, size: buffer.length, buffer });
    });
    return { files, problems };
};

/** Remove every piece held for this vendor (once their submission is saved). */
const clearStaged = (vendorId) => KycUploadChunk.deleteMany({ vendor: vendorId });

/**
 * Decorate a vendor's documents with per-request signed view/download URLs.
 * Called only after the caller's permissions have been checked.
 */
const withSignedDocuments = (vendor, safeOptions = {}) => {
    const obj = typeof vendor.toSafeJSON === 'function' ? vendor.toSafeJSON(safeOptions) : { ...vendor };
    obj.kycDocuments = (obj.kycDocuments || []).map((d) => ({
        ...d,
        label: DOC_TYPE_LABELS[d.docType] || 'Document',
        viewUrl: signedUrlFor(d, { download: false }),
        downloadUrl: signedUrlFor(d, { download: true }),
    }));
    return obj;
};

module.exports = {
    resolveToken,
    activeCorrection,
    selectedCorrectionFields,
    uploadKycDocuments,
    validateSubmission,
    applySubmission,
    validateCorrection,
    applyCorrection,
    withSignedDocuments,
    stageChunk,
    loadStagedFiles,
    clearStaged,
    VENDOR_WRITABLE,
};
