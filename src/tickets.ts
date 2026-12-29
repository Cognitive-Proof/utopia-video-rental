// Reservations that people make themselves. Scanning the QR code offers the reservation to their wallet, as a credential.
// Taking it is what reserves the film.
//
//   waiting → connected → reserved → cancelled        or, instead of reserved: declined, failed, expired, cancelled
import { randomUUID } from 'node:crypto'

import type { KitAgent, StateEvent, StatusList } from '@cognitive-proof/didcomm-kit'
import type { Db } from 'mongodb'

import { HOST, PLACE } from './config.ts'
import type { Film } from './films.ts'

export const RESERVATION_CONTEXT = `https://${HOST}/contexts/FilmReservation/v1.jsonld`
export const KIND = 'ticket'
const OFFER_MS = 10 * 60_000
const DAY = 86_400_000
const DAYS_TO_PICK_UP = 3
const MAX_OPEN = 200
/** How long a wallet has to say that it could not keep what it was sent. */
const SETTLE_MS = 2 * 60_000

export class TooBusyError extends Error {}

export type TicketState = 'waiting' | 'connected' | 'reserved' | 'cancelled' | 'declined' | 'failed' | 'expired'
const OPEN: TicketState[] = ['waiting', 'connected']
type Ticket = {
  /** The exchange's ID in the kit. */
  _id: string
  session: string
  film: string
  title: string
  minimumAge: number
  code: string
  pickupUntil: string
  statusIndex: number
  state: TicketState
  invitationUrl?: string
  /** For an open ticket, when the offer ends. */
  offerEnds: Date
  /** When the exchange with the wallet can go, once reserved. */
  settles?: Date
  /** When all of this goes. */
  expiresAt: Date
}

const seconds = (ms: number) => new Date(ms).toISOString().slice(0, 19) + 'Z'

export class Tickets {
  readonly #tickets

  constructor(
    db: Db,
    private readonly kit: Pick<KitAgent, 'did' | 'offerCredential' | 'forget'>,
    private readonly status: StatusList,
    private readonly now: () => number = Date.now,
  ) {
    this.#tickets = db.collection<Ticket>('tickets')
  }
  async init() {
    await this.#tickets.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
    await this.#tickets.createIndex({ session: 1, state: 1 })
  }

  /** One offer at a time in a browser: a new one replaces the last. Whether they may have the film is checked before. */
  async start(session: string, film: Film) {
    for (const old of await this.#tickets.find({ session, state: { $in: OPEN } }).toArray()) await this.#end(old, 'cancelled', OPEN)
    if ((await this.#tickets.countDocuments({ state: { $in: OPEN } })) >= MAX_OPEN) throw new TooBusyError()
    const now = this.now()
    const code = randomUUID().slice(0, 8).toUpperCase()
    const pickupUntil = seconds(now + DAYS_TO_PICK_UP * DAY).slice(0, 10)
    const { index, entry } = await this.status.allocate()
    const { id, invitationUrl } = await this.kit.offerCredential({
      kind: KIND,
      goal: `Reserve “${film.title}”`,
      credential: {
        '@context': ['https://www.w3.org/ns/credentials/v2', RESERVATION_CONTEXT],
        type: ['VerifiableCredential', 'FilmReservationCredential'],
        issuer: this.kit.did,
        validFrom: seconds(now),
        validUntil: `${pickupUntil}T23:59:59Z`,
        credentialStatus: entry,
        credentialSubject: { film: film.title, minimum_age: film.minimumAge, pickup_place: PLACE, pickup_until: pickupUntil, pickup_code: code },
      },
    })
    const ticket: Ticket = {
      _id: id, session, film: film.id, title: film.title, minimumAge: film.minimumAge, code, pickupUntil, statusIndex: index, state: 'waiting', invitationUrl,
      offerEnds: new Date(now + OFFER_MS), expiresAt: new Date(now + (DAYS_TO_PICK_UP + 1) * DAY),
    }
    await this.#tickets.insertOne(ticket)
    return this.#view(ticket)
  }

  async get(session: string, id: string) {
    const ticket = await this.#tickets.findOne({ _id: id, session })
    if (!ticket) return
    if (OPEN.includes(ticket.state) && ticket.offerEnds.getTime() <= this.now()) return this.#view((await this.#end(ticket, 'expired', OPEN)) ?? ticket)
    return this.#view(ticket)
  }
  async reserved(session: string) {
    const today = seconds(this.now()).slice(0, 10)
    const mine = await this.#tickets.find({ session, state: 'reserved', pickupUntil: { $gte: today } }).toArray()
    return mine.map((ticket) => this.#view(ticket))
  }
  /** Also once it is reserved: the credential in the wallet is then revoked. */
  async cancel(session: string, id: string) {
    const ticket = await this.#tickets.findOne({ _id: id, session })
    return ticket ? Boolean(await this.#end(ticket, 'cancelled', [...OPEN, 'reserved'])) : false
  }

  /** From the kit: how far the wallet is. */
  async onState({ id, state }: StateEvent) {
    if (state === 'connected' || state === 'offered') {
      await this.#tickets.updateOne({ _id: id, state: 'waiting' }, { $set: { state: 'connected' } })
      return
    }
    const ticket = await this.#tickets.findOne({ _id: id })
    if (!ticket) return
    if (state !== 'issued') return void (await this.#end(ticket, state === 'declined' ? 'declined' : 'failed', [...OPEN, 'reserved']))
    const now = this.now()
    if (ticket.offerEnds.getTime() <= now) return void (await this.#end(ticket, 'expired', OPEN))
    await this.#tickets.updateOne(
      { _id: id, state: { $in: OPEN } },
      { $set: { state: 'reserved', settles: new Date(now + SETTLE_MS) }, $unset: { invitationUrl: '' } },
    )
  }

  async sweep() {
    const now = new Date(this.now())
    for (const ticket of await this.#tickets.find({ state: { $in: OPEN }, offerEnds: { $lte: now } }).toArray()) await this.#end(ticket, 'expired', OPEN)
    // The store connected to the wallet for one thing only
    for (const { _id } of await this.#tickets.find({ state: 'reserved', settles: { $lte: now } }).toArray()) {
      await this.kit.forget(_id)
      await this.#tickets.updateOne({ _id }, { $unset: { settles: '' } })
    }
  }

  /** It is over, unless it had moved on. Whatever the wallet has of it, or still gets, is revoked. */
  async #end(ticket: Ticket, state: TicketState, from: TicketState[]) {
    const ended = await this.#tickets.findOneAndUpdate({ _id: ticket._id, state: { $in: from } }, { $set: { state }, $unset: { invitationUrl: '', settles: '' } }, { returnDocument: 'after' })
    if (!ended) return
    await this.status.revoke(ended.statusIndex)
    await this.kit.forget(ended._id)
    return ended
  }
  #view(t: Ticket) {
    const { _id: id, film, title, minimumAge, state } = t
    if (state === 'reserved') return { id, film, title, minimumAge, state, code: t.code, pickupPlace: PLACE, pickupUntil: t.pickupUntil }
    if (OPEN.includes(state)) return { id, film, title, minimumAge, state, link: t.invitationUrl, expiresAt: t.offerEnds.toISOString() }
    return { id, film, title, minimumAge, state }
  }
}
