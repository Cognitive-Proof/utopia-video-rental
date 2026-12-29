import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { createLicenceWallet } from '../demo/licence-wallet.ts'
import { browser, createWorld, day, until } from './world.ts'

let world: Awaited<ReturnType<typeof createWorld>>
before(async () => (world = await createWorld()), { timeout: 60_000 })
after(() => world?.close())

type Browser = ReturnType<typeof browser>
const settled = (visit: Browser, id: string) =>
  until('the reservation to settle', async () => {
    const { body } = await visit('GET', `/api/reservations/${id}`)
    return !['waiting', 'connected'].includes(body.state) && body
  })
const checked = (visit: Browser) =>
  until('the age check to settle', async () => {
    const { state } = (await visit('GET', '/api/adult')).body
    return state !== 'waiting' && (state as string)
  })
async function openAdult(visit: Browser) {
  await world.licence.hold(true)
  await world.licence.answer((await visit('POST', '/api/adult')).body.link)
  assert.equal(await checked(visit), 'adult')
}

test('somebody picks a film, takes the reservation in their wallet, and can cancel it', { timeout: 60_000 }, async () => {
  const [visit, wallet] = [browser(world.url), await world.wallet()]
  const { films, adult } = (await visit('GET', '/api/shelf')).body
  assert.equal(films.length, 3)
  assert.equal(adult, null)

  const offer = (await visit('POST', '/api/reservations', { film: films[0].id })).body
  assert.equal(offer.state, 'waiting')
  assert.match(offer.qr, /^data:image\/svg/)
  assert.equal(offer.code, undefined)
  await wallet.connect(offer.link)
  const { code, pickupUntil } = await settled(visit, offer.id)
  assert.match(code, /^[0-9A-F]{8}$/)
  assert.equal(pickupUntil, day(3))

  const credential = (await until('the credential', async () => (await wallet.credentials())[0])).credential as Record<string, any>
  const { id, ...said } = credential.credentialSubject
  assert.equal(id, wallet.did)
  assert.deepEqual(said, { film: films[0].title, minimum_age: 0, pickup_place: 'Utopia Video Rental, 12 Main Street', pickup_until: day(3), pickup_code: code })
  assert.equal(await world.isRevoked(credential), false)
  assert.equal((await visit('GET', '/api/shelf')).body.reservations[0].code, code)

  // It is this browser's: another can't see it or cancel it
  const other = browser(world.url)
  await other('POST', '/api/adult')
  assert.equal((await other('GET', `/api/reservations/${offer.id}`)).status, 404)
  assert.equal((await other('DELETE', `/api/reservations/${offer.id}`)).status, 404)
  assert.equal(await world.isRevoked(credential), false)
  assert.equal((await visit('DELETE', `/api/reservations/${offer.id}`)).status, 204)
  assert.equal(await world.isRevoked(credential), true)
  assert.deepEqual((await visit('GET', '/api/shelf')).body.reservations, [])
})

test('nothing is reserved if the wallet declines, or the page is closed first', { timeout: 60_000 }, async () => {
  const visit = browser(world.url)
  const no = await world.wallet({ onOffer: () => false })
  const offer = (await visit('POST', '/api/reservations', { film: 'two-left-skis' })).body
  await no.connect(offer.link)
  assert.equal((await settled(visit, offer.id)).state, 'declined')

  const second = (await visit('POST', '/api/reservations', { film: 'two-left-skis' })).body
  await visit('DELETE', `/api/reservations/${second.id}`)
  const late = await world.wallet()
  await late.connect(second.link).catch(() => undefined)
  assert.equal((await visit('GET', `/api/reservations/${second.id}`)).body.state, 'cancelled')
  assert.deepEqual(await late.credentials(), [])
})

test('an offer runs out after 10 minutes', async () => {
  const visit = browser(world.url)
  const { id } = (await visit('POST', '/api/reservations', { film: 'two-left-skis' })).body
  world.time.ahead = 10 * 60_000 + 1000
  try {
    assert.equal((await visit('GET', `/api/reservations/${id}`)).body.state, 'expired')
  } finally {
    world.time.ahead = 0
  }
})

test('a driving licence opens the back room, for half an hour and in that browser only', { timeout: 60_000 }, async () => {
  const [visit, other, wallet] = [browser(world.url), browser(world.url), await world.wallet()]
  const refused = await visit('POST', '/api/reservations', { film: 'doing-your-taxes' })
  assert.equal(refused.status, 403)
  assert.ok(!JSON.stringify((await visit('GET', '/api/shelf')).body).includes('Taxes'))

  await world.licence.hold(true)
  const { link } = (await visit('POST', '/api/adult')).body
  const [{ claims }, ...more] = (await world.licence.answer(link)) as [{ claims: { path: string[] }[] }]
  assert.deepEqual([claims.map((c) => c.path.at(-1)), more], [['age_over_18'], []])
  assert.equal(await checked(visit), 'adult')

  const { adult } = (await visit('GET', '/api/shelf')).body
  assert.deepEqual(adult.films.map((f: { title: string }) => f.title), ['Doing Your Taxes', 'Dealing with Back Pain', 'Comparing Home Insurance'])
  assert.equal((await other('GET', '/api/shelf')).body.adult, null)
  assert.equal((await other('POST', '/api/reservations', { film: 'doing-your-taxes' })).status, 403)

  const offer = (await visit('POST', '/api/reservations', { film: 'dealing-with-back-pain' })).body
  await wallet.connect(offer.link)
  assert.equal((await settled(visit, offer.id)).state, 'reserved')
  assert.equal((await visit('GET', '/api/shelf')).body.reservations.length, 1)

  world.time.ahead = 30 * 60_000 + 1000
  try {
    const shelf = (await visit('GET', '/api/shelf')).body
    assert.deepEqual([shelf.adult, shelf.reservations], [null, []])
    assert.equal((await visit('POST', '/api/reservations', { film: 'doing-your-taxes' })).status, 403)
  } finally {
    world.time.ahead = 0
  }
})

test('leaving closes the back room at once', { timeout: 60_000 }, async () => {
  const visit = browser(world.url)
  await openAdult(visit)
  assert.ok((await visit('GET', '/api/shelf')).body.adult)
  await visit('DELETE', '/api/adult?check')
  assert.ok((await visit('GET', '/api/shelf')).body.adult)
  await visit('DELETE', '/api/adult')
  assert.equal((await visit('GET', '/api/shelf')).body.adult, null)
})

test('it stays shut for a minor, a no, a licence from elsewhere, and an old code', { timeout: 60_000 }, async () => {
  const visit = browser(world.url)
  const shut = async () => assert.equal((await visit('GET', '/api/shelf')).body.adult, null)

  await world.licence.hold(false)
  await world.licence.answer((await visit('POST', '/api/adult')).body.link)
  assert.equal(await checked(visit), 'refused')
  await shut()

  await world.licence.hold(true)
  await world.licence.answer((await visit('POST', '/api/adult')).body.link, { decline: true })
  assert.equal(await checked(visit), 'failed')
  await shut()

  const elsewhere = await createLicenceWallet()
  try {
    await elsewhere.hold(true)
    await elsewhere.answer((await visit('POST', '/api/adult')).body.link)
    assert.equal(await checked(visit), 'failed')
    await shut()
  } finally {
    await elsewhere.close()
  }

  const { link } = (await visit('POST', '/api/adult')).body
  await visit('DELETE', '/api/adult?check')
  await assert.rejects(world.licence.answer(link))
  await shut()
})

test('nothing of a licence is kept', { timeout: 60_000 }, async () => {
  await openAdult(browser(world.url))
  const kept = await world.database()
  for (const secret of ['Starling', '1990-05-17', 'age_over_18', 'org.iso.18013']) assert.ok(!kept.includes(secret), secret)
})
