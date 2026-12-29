// DIDComm v2 between an agent and a wallet, with Node's own crypto: authcrypt as the wallets of Utopia World use it
// (ECDH-1PU+A256KW with A256CBC-HS512 and X25519, draft-madden-jose-ecdh-1pu-04) and did:peer:2. The encryption follows
// src/didcomm in utopia-delegate, Apache-2.0; integration/ checks the two against each other.
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync,
  randomBytes, timingSafeEqual
} from 'node:crypto'

const TYP = 'application/didcomm-encrypted+json'
const ALG = 'ECDH-1PU+A256KW'
const ENC = 'A256CBC-HS512'
const KW_IV = Buffer.alloc(8, 0xa6)
const PADDED = 4096 // so that the length of a message says nothing of what is in it

const text = b => Buffer.from(b).toString('base64url')
const bytes = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) throw new Error('not base64url')
  return Buffer.from(value, 'base64url')
}
const rawOf = key => Buffer.from(key.export({ format: 'jwk' }).x, 'base64url')
const publicOf = raw => createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: text(raw) }, format: 'jwk' })

// ---- did:peer:2 ----

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
export function toBase58(data) {
  let n = BigInt('0x' + (Buffer.from(data).toString('hex') || '0'))
  let out = ''
  for (; n > 0n; n /= 58n) out = ALPHABET[Number(n % 58n)] + out
  for (const b of data) {
    if (b) break
    out = '1' + out
  }
  return out
}
export function fromBase58(value) {
  if (value.length > 200) throw new Error('too long')
  let n = 0n
  for (const c of value) {
    if (!ALPHABET.includes(c)) throw new Error('not base58')
    n = n * 58n + BigInt(ALPHABET.indexOf(c))
  }
  const hex = n ? n.toString(16) : ''
  return Buffer.concat([Buffer.alloc(/^1*/.exec(value)[0].length), Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex')])
}
const multibase = (code, raw) => 'z' + toBase58(Buffer.concat([Buffer.from(code), raw]))

/** One side of one relationship: a DID that nobody else gets, and its key. */
export function newPeer() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  // DIDs for DIDComm also have a signing key. Nothing is signed with it here
  const signing = rawOf(generateKeyPairSync('ed25519').publicKey)
  const did = 'did:peer:2.E' + multibase([0xec, 0x01], rawOf(publicKey)) + '.V' + multibase([0xed, 0x01], signing)
  return { did, kid: did + '#key-1', privateKey }
}
function keyOf(did) {
  const part = /^did:peer:2\.Ez([1-9A-HJ-NP-Za-km-z]+)\./.exec(did)
  const raw = part && fromBase58(part[1])
  if (raw?.length !== 34 || raw[0] !== 0xec || raw[1] !== 0x01) throw new Error('not a did:peer:2 that starts with an X25519 key')
  return raw.subarray(2)
}

// ---- Authcrypt ----

const length = n => {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(n)
  return out
}
const field = value => [length(value.length), value]
/** NIST SP 800-56A's Concat KDF: one round of SHA-256 is as long as the key. */
const kdf = (z, apu, apv, tag) =>
  createHash('sha256').update(Buffer.concat([length(1), ...z, ...field(Buffer.from(ALG)), ...field(apu), ...field(apv), length(256), ...field(tag)])).digest()
/** RFC 7518, 5.2.2.1. */
function macOf(key, aad, iv, ciphertext) {
  const bits = Buffer.alloc(8)
  bits.writeBigUInt64BE(BigInt(Buffer.byteLength(aad)) * 8n)
  return createHmac('sha512', key).update(aad).update(iv).update(ciphertext).update(bits).digest().subarray(0, 32)
}
const apvOf = kid => createHash('sha256').update(kid).digest()

/** `from`: our side. `to`: the other's DID. */
export function encrypt(message, from, to) {
  const json = Buffer.from(JSON.stringify(message))
  const plaintext = Buffer.alloc(Math.ceil((json.length + 1) / PADDED) * PADDED, ' ')
  json.copy(plaintext)
  const ephemeral = generateKeyPairSync('x25519')
  const kid = to + '#key-1'
  const [apu, apv] = [Buffer.from(from.kid), apvOf(kid)]
  const epk = { kty: 'OKP', crv: 'X25519', x: text(rawOf(ephemeral.publicKey)) }
  const header = text(JSON.stringify({ typ: TYP, alg: ALG, enc: ENC, skid: from.kid, apu: text(apu), apv: text(apv), epk }))
  const [cek, iv] = [randomBytes(64), randomBytes(16)]
  const cipher = createCipheriv('aes-256-cbc', cek.subarray(32), iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = macOf(cek.subarray(0, 32), header, iv, ciphertext)
  const publicKey = publicOf(keyOf(to))
  const kek = kdf([diffieHellman({ privateKey: ephemeral.privateKey, publicKey }), diffieHellman({ privateKey: from.privateKey, publicKey })], apu, apv, tag)
  const wrap = createCipheriv('id-aes256-wrap', kek, KW_IV)
  const key = Buffer.concat([wrap.update(cek), wrap.final()])
  return JSON.stringify({ protected: header, recipients: [{ header: { kid }, encrypted_key: text(key) }], iv: text(iv), ciphertext: text(ciphertext), tag: text(tag) })
}

/** The message and the DID that sent it. Throws on anything that isn't an authcrypt message for `ours`. */
export function decrypt(sealed, ours) {
  const jwe = JSON.parse(sealed)
  const header = JSON.parse(bytes(jwe.protected))
  if (header.alg !== ALG || header.enc !== ENC || header.crit !== undefined) throw new Error('not authcrypt')
  if (header.epk?.kty !== 'OKP' || header.epk.crv !== 'X25519') throw new Error('not X25519')
  if (jwe.recipients?.length !== 1 || jwe.recipients[0].header?.kid !== ours.kid) throw new Error('not for us')
  const apu = bytes(header.apu)
  const kid = apu.toString()
  const from = kid.split('#')[0]
  if (kid !== from + '#key-1' || (header.skid !== undefined && header.skid !== kid)) throw new Error('unclear sender')
  const apv = bytes(header.apv)
  if (!apv.equals(apvOf(ours.kid))) throw new Error('apv does not match the recipient')
  const [epk, key, iv, ciphertext, tag] = [header.epk.x, jwe.recipients[0].encrypted_key, jwe.iv, jwe.ciphertext, jwe.tag].map(bytes)
  if (epk.length !== 32 || key.length !== 72 || iv.length !== 16 || tag.length !== 32) throw new Error('malformed')
  const { privateKey } = ours
  const kek = kdf([diffieHellman({ privateKey, publicKey: publicOf(epk) }), diffieHellman({ privateKey, publicKey: publicOf(keyOf(from)) })], apu, apv, tag)
  const unwrap = createDecipheriv('id-aes256-wrap', kek, KW_IV)
  const cek = Buffer.concat([unwrap.update(key), unwrap.final()])
  if (!timingSafeEqual(macOf(cek.subarray(0, 32), jwe.protected, iv, ciphertext), tag)) throw new Error('the message was changed')
  const decipher = createDecipheriv('aes-256-cbc', cek.subarray(32), iv)
  return { from, message: JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()])) }
}
