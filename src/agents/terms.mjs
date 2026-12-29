// What the store's side and the wallet's side of an agent's reservation agree on: the credentials and what is in them.
// From https://github.com/Cognitive-Proof/utopia-meatwad (approval.mjs), which has the reasoning and tests of every rule.

export const INVITATION_CONTEXT = 'https://utopia-world.dev/contexts/SignedInvitation/v1.jsonld'
export const CITIZEN_CARD = 'https://citizens.utopia-world.dev/credentials/CitizenCard/v1'
export const BIRTH_DATE = '/credentialSubject/birth_date'
const FILMS = 'https://films.utopia-world.dev/'
export const TERMS = FILMS + 'credentials/FilmReservationTerms/v1'
export const TERMS_CONTEXT = FILMS + 'contexts/FilmReservationTerms/v1.jsonld'
export const RECEIPT = FILMS + 'credentials/FilmReservationReceipt/v1'
export const RECEIPT_CONTEXT = FILMS + 'contexts/FilmReservationReceipt/v1.jsonld'
const VC = 'https://www.w3.org/ns/credentials/v2'
export const kinds = {
  invitation: { context: INVITATION_CONTEXT, type: 'SignedInvitationCredential', fields: ['invitation', 'agent'] },
  terms: {
    context: TERMS_CONTEXT, type: 'FilmReservationTermsCredential',
    fields: ['agent', 'action', 'film', 'minimum_age', 'pickup_place', 'pickup_until', 'approve_by', 'withdraw_at']
  },
  receipt: {
    context: RECEIPT_CONTEXT, type: 'FilmReservationReceiptCredential',
    fields: ['terms', 'agent', 'film', 'minimum_age', 'pickup_place', 'pickup_until', 'pickup_code', 'reserved_at']
  }
}
export const shape = ({ context, type }) => ({ '@context': [VC, context], type: ['VerifiableCredential', type] })
/** What a credential says, if it is just of this kind, with every field and no other. */
export function read(kind, { '@context': contexts, type, credentialSubject: subject }) {
  const expected = shape(kind)
  if (JSON.stringify([contexts, type]) !== JSON.stringify([expected['@context'], expected.type])) return
  const { fields } = kind
  if (Object.keys(subject).length !== fields.length || !fields.every(field => ['string', 'number'].includes(typeof subject[field]) && subject[field] !== '')) return
  return subject
}
export const hostOf = did => /^did:web:([a-z0-9.-]+(?:%3A\d+)?)$/.exec(did)?.[1].replace('%3A', ':')

export const MINUTES = 10
export const DAY = 86_400_000
export const KEEP_DAYS = 30
export const seconds = ms => Math.floor(ms / 1000)
export const timeText = ms => new Date(ms).toISOString().slice(0, 19) + 'Z'
export const dayText = ms => new Date(ms).toISOString().slice(0, 10)
export const same = (a, b) => {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && a[key] === b[key])
}

/** Whether somebody born on this day has had that birthday. Both dates are YYYY-MM-DD. */
export function isAged(age, birthDate, today) {
  if (!/^\d{4}-\d\d-\d\d$/.test(birthDate)) return false
  return Number(birthDate.slice(0, 4)) + age + birthDate.slice(4) <= today
}
