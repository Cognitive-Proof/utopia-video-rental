// The store with everything around it that is real: DIDComm wallets, a wallet with a driving licence, and for agents'
// reservations the Citizen Card, its registry and the verifier with its published configuration. Only for the run: the
// certificate roots, and the published hosts, which are mapped to this machine. The last part follows integration/ in
// utopia-meatwad, and needs credential-verifying-service-v2, citizenship-registry-trqp (built) and utopia-citizenship beside
// this repository.
import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes, webcrypto } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { createAgent, createDocumentLoader, createStatusList, readStatus, VC_V2, verifyCredential } from '@cognitiveproof/didcomm-kit'
import { createShapeCheck } from '@cognitiveproof/didcomm-kit/shacl'
import { createWallet, type WalletOptions } from '@cognitiveproof/didcomm-test-wallet'
import express, { type Express } from 'express'
import { MongoClient } from 'mongodb'

import { createLicenceWallet } from '../demo/licence-wallet.ts'
import { createStore } from '../src/app.ts'
import { INVITATION_CONTEXT } from '../src/agents/terms.mjs'
import { HOST } from '../src/config.ts'

const beside = (...parts: string[]) => path.resolve(import.meta.dirname, '../..', ...parts)
const VERIFIER = beside('credential-verifying-service-v2')
export const hasOffice = [VERIFIER + '/node_modules', beside('citizenship-registry-trqp/dist/server.js'), beside('utopia-citizenship/vocab')].every((p) => existsSync(p))
const OFFICE = 'citizens.utopia-world.dev'
const CARD_CONTEXT = `https://${OFFICE}/contexts/CitizenCard/v1.jsonld`

export async function until<T>(what: string, look: () => Promise<T | undefined | false> | T | undefined | false): Promise<T> {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    const found = await look()
    if (found) return found
  }
  throw new Error(`timed out: ${what}`)
}
export function day(offset: number, years = 0) {
  const date = new Date()
  date.setUTCFullYear(date.getUTCFullYear() + years)
  date.setUTCDate(date.getUTCDate() + offset)
  return date.toISOString().slice(0, 10)
}
const freePort = () => new Promise<number>((resolve) => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address() as { port: number }
    server.close(() => resolve(port))
  })
})
const p256Pem = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string

export async function createWorld() {
  const dir = mkdtempSync(path.join(tmpdir(), 'video-rental-'))
  const run = `video_rental_test_${process.pid}_${Date.now()}`
  const mongo = await new MongoClient(process.env.MONGODB_BASE ?? 'mongodb://127.0.0.1:27113', { serverSelectionTimeoutMS: 5000 }).connect()
  const closing: (() => unknown)[] = [
    async () => {
      for (const name of ['_store', '_office']) await mongo.db(run + name).dropDatabase()
      await mongo.close()
      rmSync(dir, { recursive: true, force: true })
    },
  ]
  const hosts: Record<string, string> = {}
  const listen = async (app: Express, port = 0) => {
    const server = app.listen(port, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    closing.push(() => (server.closeAllConnections(), new Promise((resolve) => server.close(resolve))))
    return `http://localhost:${(server.address() as { port: number }).port}`
  }

  // ---- The Citizenship Office, its registry, and the verifier ----

  const office = hasOffice ? await startOffice() : undefined
  async function startOffice() {
    const load = (file: string) => import(pathToFileURL(path.join(VERIFIER, file)).href)
    const [pki, { loadConfig }, { CredentialVerifier }, { createApp }] = await Promise.all(['scripts/pki.ts', 'src/config.ts', 'src/pipeline.ts', 'src/http.ts'].map(load))
    const YAML = createRequire(path.join(VERIFIER, 'package.json'))('yaml')
    const root = await pki.makeRoot('CN=Throwaway Utopia Root')

    const port = await freePort()
    const registry = spawn(process.execPath, ['dist/server.js'], {
      cwd: beside('citizenship-registry-trqp'), stdio: 'ignore',
      env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(port), ADMIN_TOKEN: randomBytes(24).toString('hex') },
    })
    closing.push(() => registry.kill())
    await until('the registry', () => fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false))
    // A card dated before its issuer's grant is not authorized, and dates are in whole seconds
    await new Promise((resolve) => setTimeout(resolve, 1100))

    // The published configuration, with this run's root and registry, and only the card, and nothing else changed
    const base = path.join(VERIFIER, 'config')
    const config = YAML.parse(readFileSync(path.join(base, 'verifier.utopia.yaml'), 'utf8'))
    mkdirSync(path.join(dir, 'entries'))
    writeFileSync(path.join(dir, 'root.pem'), root.cert.toString('pem'))
    writeFileSync(path.join(dir, 'entries/root.yaml'), JSON.stringify({ name: 'Throwaway', services: [{ cert: 'root.pem', status_history: [{ status: 'trusted', since: '2025-01-01T00:00:00Z' }] }] }))
    config.trustList.mock = { entries: path.join(dir, 'entries'), baseDir: dir }
    // The published one reads the registries from Utopia's signed list. This run's registry isn't in that
    const authority = 'did:web:citizenship-registry.utopia-world.dev'
    config.trqp = { registries: [{ authority, endpoint: `http://127.0.0.1:${port}` }] }
    config.credentialTypes = config.credentialTypes.filter((t: { id: string }) => t.id.startsWith(`https://${OFFICE}/`)).map((t: object) => ({ ...t, authority }))
    for (const c of config.contexts) c.file = path.join(base, c.file)
    for (const t of config.credentialTypes) for (const part of [t.context, t.shape]) part.file = path.join(base, part.file)
    writeFileSync(path.join(dir, 'verifier.yaml'), YAML.stringify(config))
    const mapped = (target: string, init?: RequestInit) => {
      const { host, pathname, search } = new URL(target)
      return fetch(hosts[host] ? hosts[host] + pathname + search : target, init)
    }
    const verifierUrl = await listen(createApp(new CredentialVerifier(loadConfig(path.join(dir, 'verifier.yaml')), { fetch: mapped })))

    const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const leaf = await pki.makeLeaf('CN=Utopia Citizenship Office', root, { keys, sanUri: `https://${OFFICE}` })
    const der = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64').match(/.{1,64}/g)!.join('\n')
    const vocab = (name: string) => readFileSync(beside('utopia-citizenship/vocab', name), 'utf8')
    const contexts = { [CARD_CONTEXT]: JSON.parse(vocab('CitizenCard-v1.jsonld')) }
    const app = express()
    hosts[OFFICE] = await listen(app)
    const db = mongo.db(run + '_office')
    const agent = await createAgent({
      app, publicUrl: hosts[OFFICE], db, walletKey: randomBytes(16).toString('hex'), label: 'Utopia Citizenship Office', contexts, formatNames: 'utopia', onState: { default: () => {} },
      checkCredential: createShapeCheck({ shape: vocab('CitizenCard-v1-full.ttl'), contexts }),
      issuer: { did: `did:web:${OFFICE}`, certificatesPem: `${leaf.cert.toString('pem')}\n${root.cert.toString('pem')}\n`, privateKeyPem: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----\n` },
    })
    closing.push(() => agent.shutdown())
    const list = createStatusList({ db, issuer: agent.did, url: `https://${OFFICE}/status/1`, sign: agent.sign })
    app.get('/status/1', async (_req, res) => res.json(await list.credential()))
    app.get('/contexts/CitizenCard/v1.jsonld', (_req, res) => void res.type('application/ld+json').send(vocab('CitizenCard-v1.jsonld')))
    const portrait = `data:image/jpeg;base64,${readFileSync(beside('utopia-citizenship/public/portraits/female.jpg')).toString('base64')}`
    return {
      verifierUrl,
      async offerCard(birthDate: string) {
        const { entry } = await list.allocate()
        const { invitationUrl } = await agent.offerCredential({
          credential: {
            '@context': [VC_V2, CARD_CONTEXT], type: ['VerifiableCredential', 'CitizenCardCredential'], issuer: agent.did,
            validFrom: new Date().toISOString().slice(0, 19) + 'Z', validUntil: `${day(-1, 5)}T23:59:59Z`, credentialStatus: entry,
            credentialSubject: {
              citizen_number: 'UT-10000001', given_name: 'Alice', family_name: 'Starling', birth_date: birthDate, portrait, issue_date: day(0), expiry_date: day(-1, 5),
              issuing_authority: 'Utopia Citizenship Office', issuing_country: 'UT', self_declared: true,
            },
          },
        })
        return invitationUrl
      },
    }
  }

  // ---- The store, and wallets ----

  const licence = await createLicenceWallet()
  closing.push(() => licence.close())
  const time = { ahead: 0 }
  const port = await freePort()
  const url = `http://localhost:${port}`
  hosts[HOST] = url
  const db = mongo.db(run + '_store')
  const store = await createStore({
    config: {
      port, publicUrl: url, production: false, mongoUri: '', walletKey: randomBytes(16).toString('hex'), issuerKeyPem: p256Pem(),
      licenceRootPem: licence.rootPem, verifierUrl: office?.verifierUrl ?? 'http://localhost:1',
    },
    db, now: () => Date.now() + time.ahead,
  })
  closing.push(() => store.close())
  await listen(store.app, port)

  let wallets = 0
  // The store's own contexts are fetched from it. These two are published elsewhere, or will be
  const contexts = {
    [INVITATION_CONTEXT]: JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../vocab/SignedInvitation-v1.jsonld'), 'utf8')),
    ...(hasOffice ? { [CARD_CONTEXT]: JSON.parse(readFileSync(beside('utopia-citizenship/vocab/CitizenCard-v1.jsonld'), 'utf8')) } : {}),
  }
  const documentLoader = createDocumentLoader({ hosts, contexts })
  return {
    url, store, time, licence, office, hosts, documentLoader,
    async wallet(options: Partial<WalletOptions> = {}) {
      const wallet = await createWallet({ dir: path.join(dir, `wallet-${++wallets}`), hosts, contexts, onOffer: () => true, ...options })
      closing.push(() => wallet.shutdown())
      return wallet
    },
    /** What anybody can see: whether the store's published list says that a credential no longer counts. */
    async isRevoked({ credentialStatus }: Record<string, any>) {
      const list = (await (await fetch(`${url}/status/1`)).json()) as Record<string, any>
      if (!(await verifyCredential(list as never, documentLoader)).verified) throw new Error('the status list is not signed by the store')
      return readStatus(list as never, credentialStatus.statusListIndex)
    },
    /** All that the store keeps, with base64 decoded too. */
    async database() {
      const text = JSON.stringify(await Promise.all((await db.collections()).map((c) => c.find().toArray())))
      return [text, ...(text.match(/[A-Za-z0-9+/_-]{40,}/g) ?? []).map((part) => Buffer.from(part, 'base64').toString('latin1'))].join('\n')
    },
    async close() {
      for (const close of closing.reverse()) await close()
    },
  }
}

/** A browser: keeps its cookie. */
export function browser(url: string) {
  let cookie = ''
  return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(url + path, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie
    return { status: response.status, body: response.status === 204 ? null : await response.json() }
  }
}
