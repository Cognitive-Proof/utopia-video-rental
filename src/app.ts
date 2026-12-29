// The store: one Express app with the wallet endpoints (DIDComm, OpenID4VP), an API for the page and one for agents.
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { createAgent, createStatusList, credentialsOf, type PresentationResult, type StateEvent, verifyPresentation } from '@cognitive-proof/didcomm-kit'
import { createShapeCheck } from '@cognitive-proof/didcomm-kit/shacl'
import express, { type Express, type Request, type Response } from 'express'
import type { Db } from 'mongodb'
import QRCode from 'qrcode'

import { createAgentCheck } from './agents/signature.ts'
import { createFilmStore, TooManyError } from './agents/store.mjs'
import { INVITATION_CONTEXT, RECEIPT_CONTEXT, TERMS_CONTEXT } from './agents/terms.mjs'
import { type Config, HOST, PLACE } from './config.ts'
import { type Film, filmById, FILMS } from './films.ts'
import { openLicenceCheck } from './licence.ts'
import { Sessions } from './sessions.ts'
import { KIND, RESERVATION_CONTEXT, Tickets, TooBusyError } from './tickets.ts'

const root = path.resolve(import.meta.dirname, '..')
const vocab = (name: string) => readFileSync(path.join(root, 'vocab', name), 'utf8')
const NO_LOG = 7 // the kit's log leaves contents out, but an error's text could still quote a card
const NAMES = ['FilmReservation', 'FilmReservationTerms', 'FilmReservationReceipt']

const logFailure = (what: string, error: unknown) => console.error(`${what}: ${(error as Error)?.name ?? 'error'}`)

export async function createStore({ config, db, now = Date.now }: { config: Config; db: Db; now?: () => number }) {
  const { publicUrl } = config
  const app: Express = express()
  app.disable('x-powered-by')
  app.set('etag', false)
  app.use((_req, res, next) => {
    res.set({
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    })
    next()
  })

  // ---- Wallets. These read their own bodies, so they come before anything else that does ----

  const contexts = Object.fromEntries(
    Object.entries({
      [RESERVATION_CONTEXT]: 'FilmReservation', [TERMS_CONTEXT]: 'FilmReservationTerms', [RECEIPT_CONTEXT]: 'FilmReservationReceipt', [INVITATION_CONTEXT]: 'SignedInvitation',
      // A copy of the Citizenship Office's, which is published for good: without it, a card that is shown can't be read
      'https://citizens.utopia-world.dev/contexts/CitizenCard/v1.jsonld': 'CitizenCard',
    }).map(([url, name]) => [url, JSON.parse(vocab(`${name}-v1.jsonld`))]),
  )
  // The wallet takes one message at a time and still waits for the kit's answer, so don't hold that for what comes next
  const inBackground = (handler: (event: StateEvent) => Promise<unknown>) => async (event: StateEvent) => {
    const work = handler(event)
    work.catch((error) => logFailure('could not follow an offer', error))
    await Promise.race([work, new Promise((resolve) => setImmediate(resolve))])
  }
  const quietly = (handler: (result: PresentationResult) => Promise<unknown>) => async (result: PresentationResult) => {
    try {
      await handler(result)
    } catch (error) {
      throw new Error(`could not handle a presentation: ${(error as Error)?.name}`) // the kit logs what a handler throws
    }
  }
  const kit = await createAgent({
    app, publicUrl, db, walletKey: config.walletKey, label: 'Utopia Video Rental', contexts, logLevel: NO_LOG,
    // Until the wallets in use know the names of didcomm-kit 0.2
    formatNames: 'utopia',
    issuer: { did: `did:web:${HOST}`, privateKeyPem: config.issuerKeyPem, ...(config.issuerCertsPem ? { certificatesPem: config.issuerCertsPem } : {}) },
    checkCredential: createShapeCheck({ shape: NAMES.map((name) => vocab(`${name}-v1-full.ttl`)).join('\n'), contexts }),
    onState: {
      [KIND]: (event) => tickets.onState(event),
      terms: inBackground((event) => desk.onOffer(event)),
      receipt: inBackground((event) => desk.onReceipt(event)),
    },
    onResult: { accept: quietly((result) => desk.onAccepted(result)), card: quietly((result) => desk.onCard(result)) },
  })
  const status = createStatusList({ db, issuer: kit.did, url: `https://${HOST}/status/1`, sign: kit.sign })
  const tickets = new Tickets(db, kit, status, now)
  const sessions = new Sessions(db, publicUrl.startsWith('https://'), now)
  const licence = await openLicenceCheck({ app, publicUrl, rootPem: config.licenceRootPem, onResult: (id, result) => sessions.onResult(id, result) })
  await tickets.init()
  await sessions.init(licence)

  // The licence check passes requests on after it has answered them
  app.use((_req, res, next) => void (res.headersSent || next()))

  // ---- What anybody can check ----

  app.get('/status/1', async (_req, res) => res.json(await status.credential()))
  for (const name of NAMES) {
    app.get(`/contexts/${name}/v1.jsonld`, (_req, res) => res.type('application/ld+json').send(vocab(`${name}-v1.jsonld`)))
    app.get(`/shapes/${name}/v1.ttl`, (_req, res) => res.type('text/turtle').send(vocab(`${name}-v1-full.ttl`)))
  }
  app.get('/health', (_req, res) => res.type('text/plain').send('ok'))

  const handle = (work: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store')
    try {
      await work(req, res)
    } catch (error) {
      if (error instanceof TooBusyError || error instanceof TooManyError) return void res.status(503).json({ error: 'The counter is busy. Try again in a few minutes.' })
      logFailure(`${req.method} ${req.route?.path}`, error)
      res.status(500).json({ error: 'Something went wrong on our side.' })
    }
  }

  // ---- People ----

  // As a drawing: an invitation makes a dense code, which must stay sharp at any size
  const qrOf = async (link: string) => `data:image/svg+xml;base64,${Buffer.from(await QRCode.toString(link, { type: 'svg', errorCorrectionLevel: 'L', margin: 2 })).toString('base64')}`
  const withQr = async <T extends { link?: string }>(view: T) => (view.link ? { ...view, qr: await qrOf(view.link) } : view)
  const listed = ({ id, title, minutes, blurb }: Film) => ({ id, title, minutes, blurb })
  const api = express.Router()
  api.use(express.json({ limit: '4kb' }))

  api.get('/shelf', handle(async (req, res) => {
    const session = sessions.read(req)
    const until = await sessions.adultUntil(session)
    const reservations = session ? await tickets.reserved(session) : []
    res.json({
      films: FILMS.filter((film) => !film.minimumAge).map(listed),
      // Without an adult session the page isn't even told the titles, of films reserved in one included
      adult: until ? { until: until.toISOString(), films: FILMS.filter((film) => film.minimumAge).map(listed) } : null,
      reservations: reservations.filter((r) => until || !r.minimumAge),
    })
  }))
  api.post('/adult', handle(async (req, res) => {
    const { state, link, expiresAt } = await sessions.startCheck(sessions.readOrStart(req, res))
    res.status(201).json(await withQr({ state, link, expiresAt: new Date(expiresAt).toISOString() }))
  }))
  api.get('/adult', handle(async (req, res) => res.json({ state: sessions.check(sessions.read(req))?.state ?? 'expired' })))
  api.delete('/adult', handle(async (req, res) => {
    const session = sessions.read(req)
    // `check`: only stop asking. An adult session that is open stays so
    if (session) await (req.query.check === undefined ? sessions.leaveAdult(session) : sessions.stopCheck(session))
    res.status(204).end()
  }))
  api.post('/reservations', handle(async (req, res) => {
    const film = filmById(req.body?.film)
    if (!film) return res.status(404).json({ error: 'We don’t have that film.' })
    const session = sessions.readOrStart(req, res)
    if (film.minimumAge && !(await sessions.adultUntil(session))) return res.status(403).json({ error: 'That film needs an adult session. Show your driving licence first.' })
    return res.status(201).json(await withQr(await tickets.start(session, film)))
  }))
  api.get('/reservations/:id', handle(async (req, res) => {
    const session = sessions.read(req)
    const ticket = session && (await tickets.get(session, String(req.params.id)))
    return ticket ? res.json(ticket) : res.status(404).json({ error: 'No such reservation.' })
  }))
  api.delete('/reservations/:id', handle(async (req, res) => {
    const session = sessions.read(req)
    return session && (await tickets.cancel(session, String(req.params.id))) ? res.status(204).end() : res.status(404).json({ error: 'No such reservation.' })
  }))
  app.use('/api', api)

  // ---- Agents ----

  /** What a holder stated about terms of ours, if both signatures are good and the terms still count. */
  async function stated({ presentation, challenge, domain }: { presentation: Record<string, unknown>; challenge: string; domain: string }) {
    const { verified, statement } = (await verifyPresentation(presentation, { challenge, domain, documentLoader: kit.documentLoader })) as { verified: boolean; statement?: string }
    if (!verified) return
    const { statusListIndex } = credentialsOf(presentation)[0]!.credentialStatus as { statusListIndex: string }
    return (await status.isRevoked(statusListIndex)) ? undefined : statement
  }
  const desk = createFilmStore({
    did: kit.did, host: HOST, place: PLACE, clock: now,
    films: Object.fromEntries(FILMS.map(({ id, title, minimumAge }) => [id, { title, minimumAge }])),
    sign: kit.sign, newStatus: async () => (await status.allocate()).entry, revokeStatus: (entry: { statusListIndex: string }) => status.revoke(entry.statusListIndex),
    offerCredential: kit.offerCredential, requestPresentation: kit.requestPresentation, forget: kit.forget,
    verifyAcceptance: async (agreement: Parameters<typeof stated>[0]) => (await stated(agreement)) === 'accept',
    verifyWithdrawal: async (agreement: Parameters<typeof stated>[0]) => (await stated(agreement)) === 'withdraw',
    async verifyCard(body: unknown) {
      const response = await fetch(`${config.verifierUrl}/verify-presentation`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(20_000),
      })
      if (!response.ok) throw new Error(`verifier answered HTTP ${response.status}`)
      return response.json()
    },
  })

  const checkAgent = createAgentCheck({ authority: new URL(publicUrl).host, now })
  const agents = express.Router()
  agents.use(express.raw({ type: () => true, limit: '4kb' }))
  const forAgent = (work: (agent: string, req: Request, res: Response) => Promise<unknown>) => handle(async (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
    const checked = checkAgent({ method: req.method, path: req.originalUrl.split('?')[0]!, body, header: (name) => req.get(name) })
    if ('error' in checked) return res.status(401).json({ error: checked.error })
    return work(checked.agent, req, res)
  })
  agents.get('/films', forAgent(async (_agent, _req, res) =>
    res.json({ films: FILMS.map((film) => ({ ...listed(film), minimum_age: film.minimumAge })), pickup_place: PLACE })))
  agents.post('/reservations', forAgent(async (agent, req, res) => {
    let film: Film | undefined
    try {
      film = filmById(JSON.parse(req.body.toString()).film)
    } catch {
      return res.status(400).json({ error: 'send JSON: { "film": "<id>" }' })
    }
    if (!film) return res.status(404).json({ error: 'no such film' })
    return res.status(201).json(await desk.ask(agent, film.id))
  }))
  agents.get('/reservations/:id', forAgent(async (agent, req, res) => {
    const state = desk.status(agent, String(req.params.id))
    return state ? res.json({ state }) : res.status(404).json({ error: 'no such request, or it has ended' })
  }))
  agents.post('/reservations/:id/reserve', forAgent(async (agent, req, res) => {
    const reservation = await desk.reserve(agent, String(req.params.id))
    return reservation ? res.json(reservation) : res.status(409).json({ error: 'not approved, or already reserved' })
  }))
  app.use('/agent', agents)
  // Where the terms say. Whoever has the statement can post it: it is signed by the person who agreed
  app.post('/withdraw', express.json({ limit: '64kb' }), handle(async (req, res) => res.json(await desk.withdraw(req.body))))

  app.use(express.static(path.join(root, 'public'), { extensions: ['html'] }))
  app.use((_req, res) => res.status(404).type('text/plain').send('Not found'))
  app.use((error: { status?: number }, _req: Request, res: Response, _next: unknown) => {
    res.status(error.status ?? 500).json({ error: 'That request could not be read.' })
  })

  const sweep = async () => {
    await Promise.all([tickets.sweep(), sessions.sweep(), desk.tidy()])
    // What a restart left of agents' requests. Theirs are over in 10 minutes
    await kit.forgetOlderThan(new Date(Date.now() - 3_600_000))
  }
  return {
    app,
    desk,
    sweep,
    whenIdle: () => kit.whenIdle(),
    close: async () => {
      await licence.close()
      await kit.shutdown()
    },
  }
}
