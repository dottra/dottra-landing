/**
 * Copyright (c) Dottra Lending Services Limited. All rights reserved.
 *
 * This source code is proprietary and confidential. Copying, distributing,
 * modifying or using it, in whole or in part, without written permission
 * from Dottra Lending Services Limited is prohibited.
 */

// Pure helpers for the /verify/ page: verification ID normalisation, response
// validation and the in-browser seal and file checks. The API contract is in
// the app repo: .spec/in-app-signing/verification.md.
//
// Nothing here touches the DOM, so it can be checked outside a browser.

/** Crockford base32 alphabet (no I, L, O, U). */
const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]{20}$/;

export type IdResult = { ok: true; id: string } | { ok: false; reason: 'empty' | 'length' | 'characters' };

/**
 * Normalises a verification ID as typed or scanned: case-insensitive, hyphens
 * and spaces ignored, I and L read as 1 and O as 0 (Crockford). Returns the ID
 * formatted as XXXX-XXXX-XXXX-XXXX-XXXX.
 */
export function normaliseId(raw: string): IdResult {
  const compact = raw
    .toUpperCase()
    .replace(/[\s\-\u2010-\u2015]+/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
  if (!compact) return { ok: false, reason: 'empty' };
  if (/[^0-9A-Z]/.test(compact) || /U/.test(compact)) return { ok: false, reason: 'characters' };
  if (compact.length !== 20) return { ok: false, reason: 'length' };
  if (!CROCKFORD.test(compact)) return { ok: false, reason: 'characters' };
  return { ok: true, id: compact.match(/.{4}/g)!.join('-') };
}

export type Seal = { algorithm: string; keyId: string; signature: string; valid: boolean };

export type Verification = {
  status: 'valid' | 'invalid' | 'unsealed';
  verificationId: string;
  document: { key: string; title: string; version: number };
  agreementNumber: string | null;
  signedAt: string;
  signer: { name: string };
  file: { sha256: string };
  seal: Seal | null;
  pdfSignature: { embedded: boolean; timestamp: { time: string; authority: string } | null } | null;
  ledger: { sequence: number; previousHash: string; entryHash: string; intact: boolean } | null;
};

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown, max = 500): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isHex64 = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isDate = (v: unknown): v is string => isStr(v, 64) && !Number.isNaN(Date.parse(v));
const isBase64url = (v: unknown): v is string => isStr(v, 1000) && /^[A-Za-z0-9_-]+$/.test(v);

/**
 * Checks a 200 response body against the contract and returns a typed copy
 * holding only the fields the page uses, or null if the shape is wrong.
 */
export function parseVerification(body: unknown): Verification | null {
  if (!isObj(body)) return null;
  const { status, verificationId, document: doc, agreementNumber, signedAt, signer, file, seal, pdfSignature, ledger } =
    body;

  if (status !== 'valid' && status !== 'invalid' && status !== 'unsealed') return null;
  if (!isStr(verificationId, 40)) return null;
  if (!isObj(doc) || !isStr(doc.title) || !Number.isInteger(doc.version)) return null;
  if (agreementNumber != null && !isStr(agreementNumber, 100)) return null;
  if (!isDate(signedAt)) return null;
  if (!isObj(signer) || !isStr(signer.name, 200)) return null;
  if (!isObj(file) || !isHex64(file.sha256)) return null;

  let parsedSeal: Seal | null = null;
  if (seal != null) {
    if (
      !isObj(seal) ||
      !isStr(seal.algorithm, 20) ||
      !isStr(seal.keyId, 200) ||
      !isBase64url(seal.signature) ||
      typeof seal.valid !== 'boolean'
    )
      return null;
    parsedSeal = { algorithm: seal.algorithm, keyId: seal.keyId, signature: seal.signature, valid: seal.valid };
  }
  if (status === 'unsealed' && parsedSeal) return null;
  if (status === 'valid' && !parsedSeal) return null;

  let parsedPdf: Verification['pdfSignature'] = null;
  if (pdfSignature != null) {
    if (!isObj(pdfSignature) || typeof pdfSignature.embedded !== 'boolean') return null;
    const ts = pdfSignature.timestamp;
    let timestamp: { time: string; authority: string } | null = null;
    if (ts != null) {
      if (!isObj(ts) || !isDate(ts.time) || !isStr(ts.authority, 300)) return null;
      timestamp = { time: ts.time, authority: ts.authority };
    }
    parsedPdf = { embedded: pdfSignature.embedded, timestamp };
  }

  let parsedLedger: Verification['ledger'] = null;
  if (ledger != null) {
    if (
      !isObj(ledger) ||
      !Number.isInteger(ledger.sequence) ||
      !isHex64(ledger.previousHash) ||
      !isHex64(ledger.entryHash) ||
      typeof ledger.intact !== 'boolean'
    )
      return null;
    parsedLedger = {
      sequence: ledger.sequence as number,
      previousHash: ledger.previousHash,
      entryHash: ledger.entryHash,
      intact: ledger.intact,
    };
  }
  if (status === 'valid' && !parsedLedger) return null;

  return {
    status,
    verificationId,
    document: { key: typeof doc.key === 'string' ? doc.key : '', title: doc.title, version: doc.version as number },
    agreementNumber: agreementNumber ?? null,
    signedAt,
    signer: { name: signer.name },
    file: { sha256: file.sha256 },
    seal: parsedSeal,
    pdfSignature: parsedPdf,
    ledger: parsedLedger,
  };
}

export type ErrorCode = 'invalid_id' | 'not_found' | 'rate_limited' | 'unavailable';

/** Maps an error response (envelope `{ error: { code } }` or HTTP status) to what the page shows. */
export function errorCode(httpStatus: number, body: unknown): ErrorCode {
  const code = isObj(body) && isObj(body.error) ? body.error.code : undefined;
  if (code === 'invalid_id' || httpStatus === 400) return 'invalid_id';
  if (code === 'not_found' || httpStatus === 404) return 'not_found';
  if (code === 'rate_limited' || httpStatus === 429) return 'rate_limited';
  return 'unavailable';
}

/** "25 December 2026, 15:25", in Lusaka time. */
export function formatLusaka(iso: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lusaka',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('day')} ${get('month')} ${get('year')}, ${get('hour')}:${get('minute')}`;
}

export function base64urlDecode(value: string): Uint8Array<ArrayBuffer> {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Lowercase hex SHA-256 of the given bytes, computed locally. */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', bytes));
}

export type PublicJwk = { kty: 'EC'; crv: 'P-256'; x: string; y: string; kid: string };

/** Picks the P-256 public key with the given kid from a /keys response. */
export function findKey(body: unknown, kid: string): PublicJwk | null {
  if (!isObj(body) || !Array.isArray(body.keys)) return null;
  for (const k of body.keys) {
    if (
      isObj(k) &&
      k.kid === kid &&
      k.kty === 'EC' &&
      k.crv === 'P-256' &&
      isBase64url(k.x) &&
      isBase64url(k.y) &&
      !('d' in k)
    ) {
      return { kty: 'EC', crv: 'P-256', x: k.x, y: k.y, kid };
    }
  }
  return null;
}

/**
 * Verifies Dottra's seal: ECDSA P-256 / SHA-256, raw r||s signature
 * (base64url) over the ASCII bytes of the lowercase hex fingerprint.
 */
export async function verifySeal(jwk: PublicJwk, signature: string, sha256: string): Promise<boolean> {
  const sig = base64urlDecode(signature);
  if (sig.length !== 64) return false;
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, new TextEncoder().encode(sha256));
}
