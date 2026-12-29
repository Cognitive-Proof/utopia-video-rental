// An agent's side of the store's API: signs each request as public/llms.txt describes.
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'

import { digestOf, signatureBase, signatureParams } from '../src/agents/signature.ts'
import { toBase58 } from './didcomm.mjs'

export function createDemoAgent(privateKey: KeyObject = generateKeyPairSync('ed25519').privateKey) {
  const raw = Buffer.from(createPublicKey(createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' }))).export({ format: 'jwk' }).x!, 'base64url')
  const did = `did:key:z${toBase58(Buffer.concat([Buffer.from([0xed, 0x01]), raw]))}`
  function headers(method: string, url: string, body = '') {
    const { host, pathname } = new URL(url)
    const digest = digestOf(body)
    const created = Math.floor(Date.now() / 1000)
    const params = signatureParams({ created, expires: created + 60, nonce: randomBytes(18).toString('base64'), keyid: did })
    const signature = sign(null, Buffer.from(signatureBase({ method, authority: host, path: pathname, digest }, params)), privateKey).toString('base64')
    return { 'content-digest': digest, 'signature-input': `sig1=${params}`, signature: `sig1=:${signature}:` }
  }
  return {
    did,
    headers,
    async call(method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
      const text = body === undefined ? undefined : JSON.stringify(body)
      const response = await fetch(url, { method, headers: headers(method, url, text), ...(text === undefined ? {} : { body: text }) })
      return { status: response.status, body: await response.json() }
    },
  }
}
