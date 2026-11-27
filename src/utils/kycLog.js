/**
 * Server log for public KYC submissions: one line per stage, every line tagged
 * with the attempt's reference, so a single submission can be followed end to
 * end in the application log:
 *
 *   [KYC 7QK2M9XD] 2026-10-06T10:31:00.120Z +0ms     received {"link":"3f9a1c…","bytes":3482113}
 *   [KYC 7QK2M9XD] 2026-10-06T10:31:00.410Z +290ms   parsed {"files":["panCard:812233",…]}
 *   [KYC 7QK2M9XD] 2026-10-06T10:31:02.300Z +2180ms  stored in Cloudinary {…}
 *   [KYC 7QK2M9XD] 2026-10-06T10:31:02.420Z +2300ms  saved to MongoDB {…}
 *   [KYC 7QK2M9XD] 2026-10-06T10:31:02.430Z +2310ms  responded {"status":200}
 *
 * The reference is created by the vendor's browser and shown to the vendor if
 * the submission fails, so a reported failure can be looked up directly. A
 * reference with no "received" line means the request never reached this app
 * (it was stopped by the web server / Passenger in front of it).
 *
 * Never logs form values, the full link token or any credential.
 */
const crypto = require('crypto');

const REFERENCE = /^[A-Za-z0-9]{6,16}$/;

const describe = (err) => (err ? {
    name: err.name,
    message: err.message,
    ...(err.code !== undefined && { code: err.code }),
    ...(err.httpCode !== undefined && { httpCode: err.httpCode }),
    ...(err.failures && { failures: err.failures }),
    ...(err.stack && { at: err.stack.split('\n').slice(1, 4).map((s) => s.trim()) }),
} : undefined);

const write = (level, req, stage, details) => {
    const k = req.kyc || {};
    const elapsed = k.start ? `+${Date.now() - k.start}ms` : '';
    const line = `[KYC ${k.ref || '-'}] ${new Date().toISOString()} ${elapsed.padEnd(8)} ${stage}`
        + (details ? ` ${JSON.stringify(details)}` : '');
    if (level === 'error') console.error(line);
    else console.log(line);
};

/**
 * First middleware on the submit route: tags the request and logs its arrival,
 * its reply, and a connection that closes before any reply was sent.
 */
const begin = (req, res, next) => {
    const asked = String(req.query?.attempt || '');
    const ref = REFERENCE.test(asked) ? asked : crypto.randomBytes(4).toString('hex').toUpperCase();
    req.kyc = { ref, start: Date.now() };

    write('info', req, 'received', {
        link: `${String(req.params.token || '').slice(0, 6)}…`,
        bytes: Number(req.headers['content-length']) || null,
    });

    let replied = false;
    res.on('finish', () => {
        replied = true;
        write(res.statusCode >= 500 ? 'error' : 'info', req, 'responded', { status: res.statusCode });
    });
    res.on('close', () => {
        if (!replied) write('error', req, 'connection closed before a reply was sent (client gave up or the proxy dropped it)');
    });
    next();
};

/**
 * Tag a request with the attempt's reference without logging its arrival —
 * for the document pieces, which only log what matters (a finished document,
 * or a refusal), not one line per piece.
 */
const tag = (req, res, next) => {
    const asked = String(req.query?.attempt || '');
    req.kyc = { ref: REFERENCE.test(asked) ? asked : crypto.randomBytes(4).toString('hex').toUpperCase(), start: Date.now() };
    next();
};

const info = (req, stage, details) => write('info', req, stage, details);
const error = (req, stage, err, details) => write('error', req, stage, { ...details, error: describe(err) });

module.exports = { begin, tag, info, error };
