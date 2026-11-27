/**
 * One-off migration: move every existing Vendor KYC link onto the 60-day rule.
 *
 * Links were issued for 30 days. New links are now valid for TOKEN_TTL_DAYS
 * (60) from the moment they are generated, and this script gives existing links
 * the same: expiry = the link's own generation date + 60 days.
 *
 *   - A link that expired under the old rule but is still within 60 days of
 *     being generated works again; one generated more than 60 days ago stays
 *     expired (and needs a new link from the CRM, as before).
 *   - Only kycTokenExpiresAt changes. The token, the link URL, the KYC status,
 *     the vendor record and its history are untouched — a submitted, approved,
 *     rejected or sent-back KYC stays exactly as it is (its form stays locked
 *     by its status, whatever the date).
 *   - An expiry is only ever moved later, never earlier. Running it twice
 *     changes nothing the second time.
 *
 * Nothing is written unless --apply is passed. Before writing, the old expiry
 * of every affected record is saved to a JSON backup next to this script
 * (ids and dates only — no vendor details).
 *
 *   node scripts/extendKycLinks.js           # dry run: report only
 *   node scripts/extendKycLinks.js --apply   # back up, then extend
 */
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const { TOKEN_TTL_DAYS } = require('../src/constants/kycConstants');

const APPLY = process.argv.includes('--apply');
const TTL_MS = TOKEN_TTL_DAYS * 86400000;
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '—');

// Mirrors Vendor#isTokenUsable: the form can still be filled in
const formOpen = (v) => v.isActive !== false
    && (['sent', 'not_sent'].includes(v.kycStatus) || (v.kycStatus === 'correction_sent' && v.kycLinkType === 'correction'));

(async () => {
    await mongoose.connect(process.env.MONGODB_URI, APPLY ? {} : { autoIndex: false, autoCreate: false });
    const db = mongoose.connection.db;
    const vendors = db.collection('vendors');
    const now = new Date();

    // Every link whose expiry falls short of generation date + TTL
    const filter = {
        kycToken: { $type: 'string' },
        kycTokenGeneratedAt: { $type: 'date' },
        $expr: {
            $or: [
                { $not: [{ $eq: [{ $type: '$kycTokenExpiresAt' }, 'date'] }] },
                { $lt: ['$kycTokenExpiresAt', { $add: ['$kycTokenGeneratedAt', TTL_MS] }] },
            ],
        },
    };
    const affected = await vendors.find(filter, { projection: {
        kycStatus: 1, kycLinkType: 1, isActive: 1, kycTokenGeneratedAt: 1, kycTokenExpiresAt: 1,
    } }).toArray();
    const noDate = await vendors.countDocuments({ kycToken: { $type: 'string' }, kycTokenGeneratedAt: { $not: { $type: 'date' } } });

    const newExpiry = (v) => new Date(new Date(v.kycTokenGeneratedAt).getTime() + TTL_MS);
    const open = affected.filter(formOpen);
    const reopened = open.filter((v) => v.kycTokenExpiresAt < now && newExpiry(v) > now);
    const stillExpired = open.filter((v) => newExpiry(v) <= now);
    const extended = open.filter((v) => v.kycTokenExpiresAt >= now);

    console.log(`Database: ${db.databaseName}  (${APPLY ? 'APPLY' : 'dry run'})  rule: ${TOKEN_TTL_DAYS} days from generation\n`);
    console.log(`Links to update                      : ${affected.length}`);
    console.log(`  form still open, valid now, extended : ${extended.length}`);
    console.log(`  form still open, expired → valid again: ${reopened.length}`);
    console.log(`  form still open, past ${TOKEN_TTL_DAYS} days anyway   : ${stillExpired.length}  (still need a new link)`);
    console.log(`  form already submitted/closed or vendor deleted (date only): ${affected.length - open.length}`);
    if (noDate) console.log(`Links without a generation date (left alone): ${noDate}`);
    const list = (label, rows) => {
        if (!rows.length) return;
        console.log(`\n${label}:`);
        rows.forEach((v) => console.log(`   ${v._id}  ${v.kycStatus}${v.kycLinkType === 'correction' ? ' (correction)' : ''}  generated ${day(v.kycTokenGeneratedAt)}  expiry ${day(v.kycTokenExpiresAt)} → ${day(newExpiry(v))}`));
    };
    list('Valid again', reopened);
    list(`Still expired (generated more than ${TOKEN_TTL_DAYS} days ago)`, stillExpired);

    if (!APPLY) {
        console.log('\nDry run — nothing changed. Re-run with --apply to update.');
        return;
    }
    if (!affected.length) {
        console.log('\nNothing to update.');
        return;
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFile = path.join(__dirname, `backup-kyc-link-expiry-${db.databaseName}-${stamp}.json`);
    fs.writeFileSync(backupFile, JSON.stringify({
        rule: `${TOKEN_TTL_DAYS} days from kycTokenGeneratedAt`,
        vendors: affected.map((v) => ({ _id: v._id, kycTokenGeneratedAt: v.kycTokenGeneratedAt, kycTokenExpiresAt: v.kycTokenExpiresAt })),
    }, null, 2));
    console.log(`\nBackup written: ${backupFile}`);

    // One update: expiry = generation date + TTL, only where that is later.
    // Raw collection on purpose — updatedAt is left as it was.
    const result = await vendors.updateMany(filter, [
        { $set: { kycTokenExpiresAt: { $add: ['$kycTokenGeneratedAt', TTL_MS] } } },
    ]);
    console.log(`Expiry dates updated: ${result.modifiedCount}`);
})()
    .then(() => mongoose.disconnect())
    .catch(async (err) => {
        console.error('Update failed:', err.message);
        await mongoose.disconnect().catch(() => {});
        process.exit(1);
    });
