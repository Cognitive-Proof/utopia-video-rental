// The other two sides of an agent's reservation, for the demo and the tests: what an agent sends its person, and how that
// person's wallet deals with it. Not part of the store. From https://github.com/Cognitive-Proof/utopia-meatwad (approval.mjs).
// Changed here: after agreeing to terms for all ages, the wallet expects a receipt and no request for a card.
import { randomUUID } from 'node:crypto'
import { BIRTH_DATE, CITIZEN_CARD, hostOf, kinds, MINUTES, read, same, seconds } from '../src/agents/terms.mjs'
import { decrypt, encrypt } from './didcomm.mjs'

export const REQUEST = 'https://utopia-world.dev/protocols/agent-approval/1.0/request'
const SKEW = 60

// ---- The agent ----

/** What the agent sends through the relay. `to`: the DID that the person's wallet gave it, not one from the relay. */
export function requestApproval(invitation, { from, to, clock = Date.now, ...change }) {
  const now = seconds(clock())
  return encrypt({
    id: randomUUID(), type: REQUEST, from: from.did, to: [to], created_time: now, expires_time: now + MINUTES * 60,
    body: { invitation }, ...change
  }, from, to)
}

// ---- The wallet ----

/**
 * The person's side, around a wallet that takes credentials, agrees to terms and shows credentials: pass it `onOffer`,
 * `onAccept` and `onRequest`. The wallet checks the store's signature on the terms when it receives them.
 * `ours`: the wallet's side with the agent. `agents`: by DID, the name and the `did:key` of each agent the person let ask.
 * `verifyInvitation`: whether the issuer of a credential signed it. True or false.
 * `ask`: shows the person what it is given, `{ agree: 'terms' }` or `{ show: 'card' }`, and returns whether they do.
 */
export function createApprover({ ours, agents, verifyInvitation, ask, clock = Date.now }) {
  let open // one at a time: a person reads one set of terms, and then shows a card for those
  const receipts = new Map() // by connection, what a receipt must be for
  const handled = new Map() // message IDs, so that one delivered twice is taken once

  function readMessage(sealed) {
    const now = seconds(clock())
    const { from, message } = decrypt(sealed, ours)
    const agent = agents.get(from)
    if (!agent) throw new Error('not one of this person’s agents')
    const { id, type, to, created_time: created, expires_time: expires, body } = message
    if (type !== REQUEST || message.from !== from || to?.length !== 1 || to[0] !== ours.did) throw new Error('not an approval request for us')
    if (!(created <= now + SKEW) || !(now < expires) || !(expires <= created + MINUTES * 60)) throw new Error('not a current message')
    if (typeof id !== 'string' || typeof body?.invitation?.credentialSubject !== 'object') throw new Error('not an approval request for us')
    return { id, expires, agent, signed: body.invitation }
  }
  /** Whose invitation it is, and that they gave it to this agent. All before anything is sent to them. */
  async function readInvitation(signed, agent) {
    const store = { issuer: signed.issuer, host: hostOf(signed.issuer) }
    const invitation = store.host && read(kinds.invitation, signed)
    if (invitation?.agent !== agent.id || !(clock() < Date.parse(signed.validUntil))) throw new Error('not a current invitation for this agent')
    if ((await verifyInvitation(signed)) !== true) throw new Error('not signed by the store')
    return { ...store, url: invitation.invitation }
  }
  const current = async connectionId => {
    await open?.connecting
    return open?.connectionId === connectionId && seconds(clock()) < open.expires ? open : undefined
  }
  /** Go on to `next` if the person agrees. Otherwise it is over. */
  async function answer(o, step, view, next) {
    if (o.step === 'busy') return false
    if (o.step !== step || !(clock() < Date.parse(o.terms.approve_by))) view = undefined
    o.step = 'busy'
    const agreed = view ? await ask(view) : false
    if (agreed && next) o.step = next
    else if (open === o) open = undefined
    return agreed
  }

  return {
    /** Take the terms, to read them: that agrees to nothing. Later, take the receipt for them. */
    async onOffer({ connectionId, credential }) {
      const due = receipts.get(connectionId)
      if (due) {
        const receipt = credential.issuer === due.issuer && read(kinds.receipt, credential)
        const matches = receipt && receipt.terms === due.id && kinds.receipt.fields.every(field => !(field in due.terms) || receipt[field] === due.terms[field])
        return Boolean(matches && receipts.delete(connectionId))
      }
      const o = await current(connectionId)
      if (!o || o.terms || credential.issuer !== o.issuer || !/^urn:uuid:/.test(credential.id)) return false
      const terms = read(kinds.terms, credential)
      if (terms?.agent !== o.agent.id || terms.action !== 'reserve' || !(clock() < Date.parse(terms.approve_by))) return false
      if (!String(terms.withdraw_at).startsWith(`https://${o.host}/`)) return false
      Object.assign(o, { id: credential.id, terms })
      return true
    },
    /** To agree to exactly those terms. */
    async onAccept({ connectionId, domain, credential }) {
      const o = await current(connectionId)
      if (!o?.terms) return false
      const { id: _holder, ...terms } = credential.credentialSubject
      const theirs = domain === o.host && credential.id === o.id && credential.issuer === o.issuer && same(terms, o.terms)
      const cardNext = terms.minimum_age !== 0
      const agreed = await answer(o, 'terms', theirs && { agree: 'terms', store: o.host, agentName: o.agent.name, terms }, cardNext && 'card')
      if (agreed && !cardNext) receipts.set(connectionId, { issuer: o.issuer, id: o.id, terms: o.terms })
      return agreed
    },
    /** Then, for the same store, to show one date from the Citizen Card. */
    async onRequest({ connectionId, domain, disclosures }) {
      const o = await current(connectionId)
      if (!o?.terms) return false
      const [asked, ...more] = disclosures
      const theirs = domain === o.host && asked?.type === CITIZEN_CARD && !more.length && !asked.missing.length && Object.keys(asked.reveals).join() === BIRTH_DATE
      const agreed = await answer(o, 'card', theirs && { show: 'card', store: o.host, birthDate: asked.reveals[BIRTH_DATE], minimumAge: o.terms.minimum_age })
      if (agreed) receipts.set(connectionId, { issuer: o.issuer, id: o.id, terms: o.terms })
      return agreed
    },
    /**
     * Take a request from the relay. `connect`: the wallet's. Resolves to the connection on which the store then asks.
     * Confirm the message to the relay once this has resolved: until then the relay has it still.
     */
    async handle(sealed, connect) {
      const now = seconds(clock())
      for (const [id, expires] of handled) if (now >= expires) handled.delete(id)
      for (const [id, { terms }] of receipts) if (clock() >= Date.parse(terms.approve_by) + SKEW * 1000) receipts.delete(id)
      const { id, expires, agent, signed } = readMessage(sealed)
      if (handled.has(id)) throw new Error('already handled')
      if (open && now < open.expires) throw new Error('another approval is open')
      handled.set(id, expires)
      const o = { agent, expires, step: 'terms' }
      open = o
      try {
        const { url, ...store } = await readInvitation(signed, agent)
        Object.assign(o, store)
        const connection = connect(url)
        // The store can make its offer before we know which connection it is on
        o.connecting = connection.then(({ connectionId }) => { o.connectionId = connectionId }, () => undefined)
        return (await connection).connectionId
      } catch (error) {
        handled.delete(id)
        if (open === o) open = undefined
        throw error
      }
    }
  }
}

/**
 * Take back an agreement, with the terms as the wallet has them. `sign`: the wallet's `withdraw`. `post`: sends JSON to a
 * URL and resolves to whether it was taken. The terms name the URL, and the wallet took none that isn't the store's.
 */
export async function withdraw(credential, { sign, post }) {
  const presentation = await sign(credential.id, { challenge: credential.id, domain: hostOf(credential.issuer) })
  return post(credential.credentialSubject.withdraw_at, presentation)
}
