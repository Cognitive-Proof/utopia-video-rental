// Which agent sent this request? HTTP Message Signatures (RFC 9421) with Ed25519, tagged as Web Bot Auth has it. The keyid is
// the agent's did:key, the same that a person's wallet knows it by, so there is no key directory to look up.
import { createHash, createPublicKey, type KeyObject, verify } from 'node:crypto'

const COVERED = ['@method', '@authority', '@path', 'content-digest']
const MAX_SECONDS = 300
const SKEW = 60
const MAX_NONCES = 10_000

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function keyOf(did: string): KeyObject | undefined {
  const encoded = /^did:key:z(6Mk[1-9A-HJ-NP-Za-km-z]{44,45})$/.exec(did)?.[1]
  if (!encoded) return
  let n = 0n
  for (const c of encoded) n = n * 58n + BigInt(ALPHABET.indexOf(c))
  const raw = Buffer.from(n.toString(16).padStart(68, '0'), 'hex')
  if (raw.length !== 34 || raw[0] !== 0xed || raw[1] !== 0x01) return
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.subarray(2).toString('base64url') }, format: 'jwk' })
}
export const digestOf = (body: Buffer | string) => `sha-256=:${createHash('sha256').update(body).digest('base64')}:`

export type SignedRequest = { method: string; authority: string; path: string; digest: string }
/** What is signed. `params` is what follows `sig1=` in Signature-Input. */
export const signatureBase = ({ method, authority, path, digest }: SignedRequest, params: string) =>
  [`"@method": ${method}`, `"@authority": ${authority}`, `"@path": ${path}`, `"content-digest": ${digest}`, `"@signature-params": ${params}`].join('\n')
export const signatureParams = (o: { created: number; expires: number; nonce: string; keyid: string }) =>
  `(${COVERED.map((name) => `"${name}"`).join(' ')});created=${o.created};expires=${o.expires};nonce="${o.nonce}";keyid="${o.keyid}";alg="ed25519";tag="web-bot-auth"`

const INPUT = /^sig1=(\("@method" "@authority" "@path" "content-digest"\);created=(\d{1,12});expires=(\d{1,12});nonce="([\w+/=-]{16,100})";keyid="(did:key:z\w{40,60})";alg="ed25519";tag="web-bot-auth")$/

export function createAgentCheck({ authority, now = Date.now }: { authority: string; now?: () => number }) {
  const nonces = new Map<string, number>() // to when each can't be used again

  /** The agent's DID, or why not. */
  return (request: { method: string; path: string; body: Buffer; header(name: string): string | undefined }): { agent: string } | { error: string } => {
    const at = Math.floor(now() / 1000)
    const input = INPUT.exec(request.header('signature-input') ?? '')
    const signature = /^sig1=:([A-Za-z0-9+/]{86}==):$/.exec(request.header('signature') ?? '')?.[1]
    if (!input || !signature) return { error: 'sign the request as /llms.txt describes' }
    const [, params, created, expires, nonce, agent] = input as unknown as [string, string, string, string, string, string]
    if (Number(created) > at + SKEW || Number(expires) <= at || Number(expires) - Number(created) > MAX_SECONDS) return { error: 'the signature is not current' }
    const digest = digestOf(request.body)
    if (request.header('content-digest') !== digest) return { error: 'the content digest does not match the body' }
    const key = keyOf(agent)
    const base = signatureBase({ method: request.method, authority, path: request.path, digest }, params)
    if (!key || !verify(null, Buffer.from(base), key, Buffer.from(signature, 'base64'))) return { error: 'the signature does not verify' }
    for (const [used, until] of nonces) if (until <= at) nonces.delete(used)
    if (nonces.has(agent + nonce) || nonces.size >= MAX_NONCES) return { error: 'this nonce was used before' }
    nonces.set(agent + nonce, Number(expires))
    return { agent }
  }
}
