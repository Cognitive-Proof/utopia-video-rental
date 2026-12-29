// Configuration, from environment variables only.
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Who the store is in everything it signs. Fixed, not taken from PUBLIC_URL, because its credential types live there. On
 * another address, a wallet must be told where this host is served (OWT_HOSTS, WALLET_HOSTS).
 */
export const HOST = 'films.utopia-world.dev'
export const PLACE = 'Utopia Video Rental, 12 Main Street'

export type Config = {
  port: number
  /** Where browsers and wallets reach the store. */
  publicUrl: string
  production: boolean
  mongoUri: string
  walletKey: string
  issuerKeyPem: string
  issuerCertsPem?: string
  /** The root certificate that driving licences must lead to. */
  licenceRootPem: string
  verifierUrl: string
}

export function readConfig(env: Record<string, string | undefined> = process.env): Config {
  const production = env.NODE_ENV === 'production'
  const need = (key: string, fallback?: string) => {
    const value = env[key]?.trim() || (production ? undefined : fallback)
    if (!value) throw new Error(`${key} must be set`)
    return value
  }
  const port = Number(env.PORT || 4113)
  const walletKey = need('WALLET_KEY', 'utopia-video-rental-dev-key')
  if (walletKey.length < 16) throw new Error('WALLET_KEY must be at least 16 characters')
  const issuerKey = need('ISSUER_KEY', 'data/issuer.pem')
  if (!production && !existsSync(issuerKey)) {
    mkdirSync(path.dirname(issuerKey), { recursive: true })
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    writeFileSync(issuerKey, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  }
  return {
    port,
    publicUrl: need('PUBLIC_URL', `http://localhost:${port}`).replace(/\/+$/, ''),
    production,
    mongoUri: need('MONGODB_URI', 'mongodb://127.0.0.1:27113/utopia-video-rental'),
    walletKey,
    issuerKeyPem: readFileSync(issuerKey, 'utf8'),
    ...(env.ISSUER_CERTS?.trim() ? { issuerCertsPem: readFileSync(env.ISSUER_CERTS.trim(), 'utf8') } : {}),
    licenceRootPem: readFileSync(env.LICENCE_ROOT?.trim() || 'config/utopia-dmv-iaca.pem', 'utf8'),
    verifierUrl: need('VERIFIER_URL', 'https://verify.utopia-world.dev').replace(/\/+$/, ''),
  }
}
