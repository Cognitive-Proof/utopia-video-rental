import type { KitAgent, PresentationResult, StateEvent } from '@cognitive-proof/didcomm-kit'

export class TooManyError extends Error {}
type Statement = { presentation: Record<string, unknown>; challenge: string; domain: string }
type Entry = { statusListIndex: string }
export type FilmState = 'requested' | 'offered' | 'accepted' | 'approved' | 'reserved' | 'picked up' | 'declined' | 'refused' | 'withdrawn' | 'cancelled'
export function createFilmStore(options: {
  did: string
  host: string
  place: string
  films: Record<string, { title: string; minimumAge: number }>
  daysToPickUp?: number
  sign: KitAgent['sign']
  newStatus(): Promise<Entry>
  revokeStatus(entry: Entry): Promise<unknown>
  offerCredential: KitAgent['offerCredential']
  requestPresentation: KitAgent['requestPresentation']
  forget: KitAgent['forget']
  verifyAcceptance(agreement: Statement): Promise<boolean>
  verifyWithdrawal(statement: Statement): Promise<boolean>
  verifyCard(body: unknown): Promise<any>
  clock?: () => number
}): {
  tidy(): Promise<void>
  ask(agent: string, filmId: string): Promise<{ id: string; invitation: Record<string, any> }>
  onOffer(event: StateEvent): Promise<void>
  onAccepted(result: PresentationResult): Promise<void>
  onCard(result: PresentationResult): Promise<void>
  onReceipt(event: StateEvent): Promise<void>
  status(agent: string, id: string): FilmState | undefined
  reserve(agent: string, id: string): Promise<{ film: string; place: string; until: string; code: string; receipt: boolean } | undefined>
  withdraw(presentation: unknown): Promise<boolean>
  cancel(id: string): Promise<boolean>
  pickUp(code: string): string | undefined
  agreement(id: string): Statement | undefined
  stored(): string
}
