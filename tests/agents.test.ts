import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { verifyCredential } from '@cognitive-proof/didcomm-kit'

import { createDemoAgent } from '../demo/agent.ts'
import { newPeer } from '../demo/didcomm.mjs'
import { createApprover, requestApproval, type View, withdraw } from '../demo/person.mjs'
import { HOST } from '../src/config.ts'
import { RECEIPT, TERMS } from '../src/agents/terms.mjs'
import { createWorld, day, hasOffice, until } from './world.ts'

let world: Awaited<ReturnType<typeof createWorld>>
before(async () => (world = await createWorld()), { timeout: 60_000 })
after(() => world?.close())

const agent = createDemoAgent()
const at = (path: string) => `${world.url}/agent${path}`

/** A person whose wallet knows the agent, with a Citizen Card if they have a date of birth. */
async function person(birthDate?: string, answer: (view: View) => boolean = () => true) {
  const [mine, theirs] = [newPeer(), newPeer()]
  const shown: View[] = []
  const approver = createApprover({
    ours: mine, agents: new Map([[theirs.did, { name: 'LibreChat', id: agent.did }]]),
    verifyInvitation: async (credential) => (await verifyCredential(credential as never, world.documentLoader)).verified,
    ask: (view) => (shown.push(view), answer(view)),
  })
  let collecting = true
  const wallet = await world.wallet({ onOffer: (offer) => collecting || approver.onOffer(offer), onAccept: approver.onAccept, onRequest: approver.onRequest })
  if (birthDate) assert.equal((await wallet.next(await wallet.connect(await world.office!.offerCard(birthDate)))).type, 'received')
  collecting = false
  return { wallet, approver, shown, from: theirs, to: mine.did }
}
async function request(who: Awaited<ReturnType<typeof person>>, film: string) {
  const { status, body } = await agent.call('POST', at('/reservations'), { film })
  assert.equal(status, 201)
  await who.approver.handle(requestApproval(body.invitation, { from: who.from, to: who.to }), who.wallet.connect)
  const state = await until('the store to decide', async () => {
    const now = (await agent.call('GET', at(`/reservations/${body.id}`))).body.state
    return ['approved', 'declined', 'refused'].includes(now) && (now as string)
  })
  return { id: body.id as string, state }
}
const kept = (who: Awaited<ReturnType<typeof person>>, type: string) =>
  until(type, async () => (await who.wallet.credentials()).find((c) => c.types.includes(type))?.credential as Record<string, any> | undefined)

test('an agent reserves an adult film: terms, card, code and receipt. Then the person withdraws', { timeout: 60_000, skip: !hasOffice && 'needs the repositories beside this one' }, async () => {
  const alice = await person('1990-05-17')
  const { id, state } = await request(alice, 'doing-your-taxes')
  assert.equal(state, 'approved')
  const [terms, card, ...more] = alice.shown as [any, any]
  assert.deepEqual([terms.agree, terms.store, terms.agentName, terms.terms.film, terms.terms.minimum_age], ['terms', HOST, 'LibreChat', 'Doing Your Taxes', 18])
  assert.deepEqual([card, more], [{ show: 'card', store: HOST, birthDate: '1990-05-17', minimumAge: 18 }, []])

  const { status, body } = await agent.call('POST', at(`/reservations/${id}/reserve`))
  assert.equal(status, 200)
  assert.deepEqual([body.film, body.until, body.receipt], ['Doing Your Taxes', day(3), true])
  assert.equal((await agent.call('POST', at(`/reservations/${id}/reserve`))).status, 409)
  const receipt = await kept(alice, RECEIPT)
  assert.equal(receipt.credentialSubject.pickup_code, body.code)
  assert.equal(await world.isRevoked(receipt), false)
  assert.ok(!(world.store.desk.stored() + (await world.database())).includes('1990-05-17'))

  const post = async (url: string, statement: unknown) => {
    assert.equal(url, `https://${HOST}/withdraw`)
    return (await fetch(`${world.url}/withdraw`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(statement) })).json()
  }
  assert.equal(await withdraw(await kept(alice, TERMS), { sign: alice.wallet.withdraw, post }), true)
  assert.equal((await agent.call('GET', at(`/reservations/${id}`))).body.state, 'withdrawn')
  assert.equal(await world.isRevoked(receipt), true)
})

test('18 today is old enough. A day short of it is not, and the agent isn’t told why', { timeout: 60_000, skip: !hasOffice && 'needs the repositories beside this one' }, async () => {
  assert.equal((await request(await person(day(0, -18)), 'doing-your-taxes')).state, 'approved')
  const { id, state } = await request(await person(day(1, -18)), 'doing-your-taxes')
  assert.equal(state, 'refused')
  assert.deepEqual((await agent.call('GET', at(`/reservations/${id}`))).body, { state: 'refused' })
  assert.equal((await agent.call('POST', at(`/reservations/${id}/reserve`))).status, 409)
})

test('a film for all ages takes an agreement but no card', { timeout: 60_000 }, async () => {
  const alice = await person()
  const { id, state } = await request(alice, 'two-left-skis')
  assert.equal(state, 'approved')
  assert.deepEqual(alice.shown.map((view) => Object.keys(view)[0]), ['agree'])
  const { code } = (await agent.call('POST', at(`/reservations/${id}/reserve`))).body
  assert.equal((await kept(alice, RECEIPT)).credentialSubject.pickup_code, code)
})

test('without the person’s agreement there is no reservation', { timeout: 60_000 }, async () => {
  const alice = await person(undefined, () => false)
  const { id, state } = await request(alice, 'two-left-skis')
  assert.equal(state, 'declined')
  assert.equal((await agent.call('POST', at(`/reservations/${id}/reserve`))).status, 409)
})

test('an agent is who signed the request, and sees only its own', async () => {
  const other = createDemoAgent()
  const { body } = await agent.call('POST', at('/reservations'), { film: 'two-left-skis' })
  assert.equal((await other.call('GET', at(`/reservations/${body.id}`))).status, 404)
  assert.equal((await other.call('POST', at(`/reservations/${body.id}/reserve`))).status, 409)

  const send = async (headers: Record<string, string>, { path = '/films', method = 'GET', text }: { path?: string; method?: string; text?: string } = {}) =>
    (await fetch(at(path), { method, headers, ...(text ? { body: text } : {}) })).status
  assert.equal(await send({}), 401)
  const once = agent.headers('GET', at('/films'))
  assert.equal(await send(once), 200)
  assert.equal(await send(once), 401, 'a replay')
  assert.equal(await send(agent.headers('GET', at('/films')), { path: `/reservations/${body.id}` }), 401, 'for another path')
  assert.equal(await send(agent.headers('GET', 'https://elsewhere.example/agent/films')), 401, 'for another site')
  const film = '{"film":"two-left-skis"}'
  assert.equal(await send(agent.headers('POST', at('/reservations'), film), { path: '/reservations', method: 'POST', text: film.replace('two-left-skis', 'doing-your-taxes') }), 401, 'another body')
  const forged = agent.headers('GET', at('/films'))
  assert.equal(await send({ ...forged, 'signature-input': forged['signature-input'].replace(agent.did, other.did) }), 401, 'another agent')
  const old = agent.headers('GET', at('/films'))
  world.time.ahead = 61_000
  try {
    assert.equal(await send(old), 401, 'too late')
  } finally {
    world.time.ahead = 0
  }
})

test('an agent can have five requests open', async () => {
  const eager = createDemoAgent()
  const ask = async () => (await eager.call('POST', at('/reservations'), { film: 'two-left-skis' })).status
  for (let i = 0; i < 5; i++) assert.equal(await ask(), 201)
  assert.equal(await ask(), 503)
})
