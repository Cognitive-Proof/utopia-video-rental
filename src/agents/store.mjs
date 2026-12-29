// The store's side of a reservation that an agent makes for a person: the store offers terms, the person countersigns them in
// their wallet, and shows their age if the film needs it. From https://github.com/Cognitive-Proof/utopia-meatwad (approval.mjs).
// Changed here: a film for all ages needs no card, and there is a limit to how many requests can be open.
import { randomUUID } from 'node:crypto'
import { BIRTH_DATE, CITIZEN_CARD, DAY, dayText, isAged, KEEP_DAYS, kinds, MINUTES, same, shape, TERMS, timeText } from './terms.mjs'

const OPEN_PER_AGENT = 5
const OPEN_IN_ALL = 200
export class TooManyError extends Error {}

/**
 * A film rental store. People reserve a film and pay when they pick it up, which is not our business here.
 *
 *   requested → offered → accepted → approved → reserved → picked up
 *
 *   requested  the agent asked, and nobody has taken the terms     approved  a good card by the same key, old enough
 *   offered    a wallet has the terms                              reserved  the agent used it. The person gets a receipt
 *   accepted   they are countersigned: the agreement. A film for all ages is then approved at once
 *
 * Until `reserved` it can end as `declined` (the person's no) or `refused` (something didn't check out), or run out after 10
 * minutes. From `accepted` until `picked up` the person can withdraw, and until then the store can cancel. Then the agent
 * can't reserve, the code is no use, and the status list says that terms and receipt no longer count.
 *
 *   films              by ID: { title, minimumAge }. The store's own: an agent asks for a film, and has no say in the rest
 *   sign               signs a public credential, here the invitation, with the store's key
 *   newStatus, revokeStatus   an entry in the store's status list, as every credential has, and to revoke by that entry
 *   offerCredential, requestPresentation, forget   of the DIDComm kit
 *   verifyAcceptance, verifyWithdrawal   a presentation of the terms: both signatures, what it states, the challenge and the
 *                      domain, and that the terms aren't revoked. True or false
 *   verifyCard         the verifier's POST /verify-presentation
 * Agents stand for sessions that Web Bot Auth has authenticated: each is its `did:key`.
 */
export function createFilmStore({
  did, host, place, films, daysToPickUp = 3, sign, newStatus, revokeStatus, offerCredential, requestPresentation, forget,
  verifyAcceptance, verifyWithdrawal, verifyCard, clock = Date.now
}) {
  const DONE = ['reserved', 'picked up', 'withdrawn', 'cancelled']
  const reservations = new Map() // by the ID of the terms
  const exchanges = new Map() // the kit's exchange IDs, to the terms' IDs
  /** What came to nothing goes when its time is up. An agreement stays for 30 days after the last day to pick up. */
  const over = r => clock() >= (DONE.includes(r.state) ? Date.parse(r.terms.pickup_until) + (1 + KEEP_DAYS) * DAY : Date.parse(r.terms.approve_by))

  const revoke = r => Promise.all(r.entries.map(entry => revokeStatus(entry)))
  const drop = exchange => {
    reservations.get(exchanges.get(exchange))?.exchanges.delete(exchange)
    exchanges.delete(exchange)
    return forget(exchange)
  }
  const dropAll = r => Promise.all([...r.exchanges].map(drop))
  async function end(r, state) {
    r.state = state
    await revoke(r)
    await dropAll(r)
  }
  // Every operation starts here, so nothing depends on a clean-up job having run. If it fails, the next one tries again
  async function tidy() {
    await Promise.allSettled([...reservations.values()].filter(over).map(async r => {
      if (!DONE.includes(r.state)) await revoke(r)
      await dropAll(r)
      reservations.delete(r.id)
    }))
  }
  const current = id => {
    const r = reservations.get(id)
    return r && !over(r) ? r : undefined
  }
  const forAgent = (agent, id) => {
    const r = current(id)
    return r?.agent === agent ? r : undefined
  }
  const note = (r, exchange) => {
    exchanges.set(exchange, r.id)
    r.exchanges.add(exchange)
  }
  const statusFor = async r => {
    const entry = await newStatus()
    r.entries.push(entry)
    return entry
  }

  const working = new Set()
  /**
   * Deal with an answer, if its reservation waits for just that. `work` resolves to how it ends, if it does.
   * If it throws, that is no answer: the same can come again.
   */
  async function answered(exchange, state, work) {
    // The wallet can answer a request before we have noted what it is for
    await Promise.allSettled(working)
    await tidy()
    const r = current(exchanges.get(exchange))
    if (!r) return drop(exchange)
    if (r.state !== state || r.busy) return
    r.busy = true
    const job = Promise.resolve(r).then(work)
    working.add(job)
    let ending
    try {
      ending = await job
    } finally {
      r.busy = false
      working.delete(job)
    }
    if (ending && r.state === state) return end(r, ending)
    // Ended meanwhile, by the person or the store: that goes, with anything asked since
    if (DONE.includes(r.state)) return dropAll(r)
    // The last exchange stays until the receipt is sent: the connection goes with it
    if (r.state !== 'approved') return drop(exchange)
  }
  /** Move on, unless the store or the person ended it meanwhile, or the time did. */
  const advance = (r, from, to) => {
    if (r.state !== from || over(r)) return false
    r.state = to
    return true
  }
  const ending = error => error ? 'refused' : 'declined'
  const theirs = (r, holder, credential, more) =>
    holder === r.holder && credential?.id === r.id && !more.length && credential.issuer === did && same(credential.credentialSubject, { id: r.holder, ...r.terms })

  return {
    tidy,
    /** The invitation is signed, so that a wallet knows whose it is before it connects. */
    async ask(agent, filmId) {
      await tidy()
      const film = Object.hasOwn(films, filmId) ? films[filmId] : undefined
      if (!film) throw new Error('no such film')
      const open = [...reservations.values()].filter(r => !DONE.includes(r.state))
      if (open.length >= OPEN_IN_ALL || open.filter(r => r.agent === agent).length >= OPEN_PER_AGENT) throw new TooManyError('too many open requests')
      const now = clock()
      const id = 'urn:uuid:' + randomUUID()
      const terms = {
        agent, action: 'reserve', film: film.title, minimum_age: film.minimumAge, pickup_place: place,
        pickup_until: dayText(now + daysToPickUp * DAY), approve_by: timeText(now + MINUTES * 60_000), withdraw_at: `https://${host}/withdraw`
      }
      const r = { id, agent, terms, state: 'requested', entries: [], exchanges: new Set() }
      const dates = { validFrom: timeText(now), validUntil: terms.pickup_until + 'T23:59:59Z' }
      const credentialStatus = await statusFor(r)
      const { id: exchange, invitationUrl } = await offerCredential({
        kind: 'terms', goal: `Reserve “${film.title}”`, credential: { ...shape(kinds.terms), id, issuer: did, ...dates, credentialStatus, credentialSubject: terms }
      })
      reservations.set(id, r)
      note(r, exchange)
      const invitation = await sign({
        ...shape(kinds.invitation), issuer: did, validFrom: dates.validFrom, validUntil: terms.approve_by, credentialSubject: { invitation: invitationUrl, agent }
      })
      return { id, invitation }
    },
    /** The kit's `onState` for the offer. Once a wallet has the terms, ask whoever holds them to agree. */
    async onOffer({ id, state, connectionId, holder }) {
      if (!['issued', 'declined', 'failed'].includes(state)) return
      await answered(id, 'requested', async r => {
        if (state !== 'issued') return ending(state === 'failed')
        const request = await requestPresentation({
          kind: 'accept', connectionId, domain: host,
          query: [{ type: TERMS, id: r.id, accept: true, reveal: [], reason: `Do you agree to these terms for “${r.terms.film}”?` }]
        })
        note(r, request.id)
        r.holder = holder
        advance(r, 'requested', 'offered')
      })
    },
    /** The countersigned terms. They are kept: with the store's signature inside the person's, they are the agreement. */
    async onAccepted({ id, declined, error, presentation, holder, challenge, domain, connectionId }) {
      await answered(id, 'offered', async r => {
        if (declined) return ending(error)
        const [credential, ...more] = [presentation.verifiableCredential].flat()
        if (domain !== host || !theirs(r, holder, credential, more) || (await verifyAcceptance({ presentation, challenge, domain })) !== true) return 'refused'
        // For all ages: there is nothing to check, so nothing is asked
        if (r.terms.minimum_age === 0) {
          if (advance(r, 'offered', 'approved')) Object.assign(r, { agreement: { presentation, challenge, domain }, connectionId })
          return
        }
        const request = await requestPresentation({
          kind: 'card', connectionId, domain: host,
          query: [{ type: CITIZEN_CARD, reveal: [BIRTH_DATE], reason: `To check that you are ${r.terms.minimum_age} or over. It is not kept` }]
        })
        note(r, request.id)
        if (advance(r, 'offered', 'accepted')) r.agreement = { presentation, challenge, domain }
      })
    },
    /** The Citizen Card, only to verify who agreed. Nothing of it is kept but the outcome. */
    async onCard({ id, declined, error, presentation, holder, challenge, domain, connectionId }) {
      await answered(id, 'accepted', async r => {
        if (declined) return ending(error)
        const report = await verifyCard({ presentation, challenge, domain, expectedTypes: [CITIZEN_CARD] })
        const born = report.credentials?.length === 1 ? report.credentials[0].disclosed?.birth_date : undefined
        const good = report.verified === true && holder === r.holder && domain === host && isAged(r.terms.minimum_age, born, dayText(clock()))
        if (!good) return 'refused'
        if (advance(r, 'accepted', 'approved')) r.connectionId = connectionId
      })
    },
    /** The kit's `onState` for the receipt. */
    async onReceipt({ id, state }) {
      if (['issued', 'declined', 'failed'].includes(state)) await drop(id)
    },
    /** For the agent that asked: nobody else learns how it stands. */
    status: (agent, id) => forAgent(agent, id)?.state,
    /**
     * Once, and only what was approved. The code is for the counter, and the person has it too, on their receipt.
     * `receipt`: whether that could be sent. The reservation holds either way.
     */
    async reserve(agent, id) {
      const r = forAgent(agent, id)
      if (!r || !advance(r, 'approved', 'reserved')) return
      r.code = randomUUID().slice(0, 8).toUpperCase()
      const { agent: _, action, approve_by, withdraw_at, ...rest } = r.terms
      const before = [...r.exchanges]
      let receipt = false
      try {
        const now = clock()
        const credentialStatus = await statusFor(r)
        if (r.state === 'reserved') {
          const offer = await offerCredential({
            kind: 'receipt', connectionId: r.connectionId, holder: r.holder,
            credential: {
              ...shape(kinds.receipt), issuer: did, validFrom: timeText(now), validUntil: r.terms.pickup_until + 'T23:59:59Z', credentialStatus,
              credentialSubject: { terms: id, agent, ...rest, pickup_code: r.code, reserved_at: timeText(now) }
            }
          })
          note(r, offer.id)
          receipt = true
        }
      } catch (error) {
        console.error('no receipt for ' + id + ': ' + error.message)
      }
      // Withdrawn meanwhile: then the receipt is revoked too
      if (r.state !== 'reserved') return void await dropAll(r)
      await Promise.all(before.map(drop))
      return { film: r.terms.film, place, until: r.terms.pickup_until, code: r.code, receipt }
    },
    /** What the person posts to `withdraw_at`. True once it is withdrawn, also if it was already. */
    async withdraw(presentation) {
      await tidy()
      const [credential, ...more] = [presentation?.verifiableCredential].flat()
      const r = current(credential?.id)
      const can = () => ['accepted', 'approved', 'reserved', 'withdrawn'].includes(r.state)
      if (!r || !theirs(r, presentation.holder, credential, more)) return false
      if ((await verifyWithdrawal({ presentation, challenge: r.id, domain: host })) !== true || !can()) return false
      await end(r, 'withdrawn')
      return true
    },
    /** The store can't keep to it, for instance because the film is damaged. */
    async cancel(id) {
      const r = current(id)
      if (!r || ['declined', 'refused', 'picked up', 'withdrawn'].includes(r.state)) return false
      await end(r, 'cancelled')
      return true
    },
    /** At the counter, once, up to and including the last day. */
    pickUp(code) {
      const r = [...reservations.values()].find(r => r.state === 'reserved' && r.code === code)
      if (!r || dayText(clock()) > r.terms.pickup_until) return
      r.state = 'picked up'
      return r.terms.film
    },
    /** What the person agreed to, for anybody to check: see `verifyAcceptance`. */
    agreement: id => current(id)?.agreement,
    stored: () => JSON.stringify([...reservations.values()])
  }
}
