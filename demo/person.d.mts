import type { AcceptView, OfferView, RequestView } from '@cognitive-proof/didcomm-test-wallet'

import type { Peer } from './didcomm.mjs'

export type View =
  | { agree: 'terms'; store: string; agentName: string; terms: Record<string, any> }
  | { show: 'card'; store: string; birthDate: string; minimumAge: number }
export function requestApproval(invitation: unknown, options: { from: Peer; to: string; clock?: () => number }): string
export function createApprover(options: {
  ours: Peer
  agents: Map<string, { name: string; id: string }>
  verifyInvitation(credential: Record<string, unknown>): Promise<boolean>
  ask(view: View): boolean | Promise<boolean>
  clock?: () => number
}): {
  onOffer(offer: OfferView): Promise<boolean>
  onAccept(request: AcceptView): Promise<boolean>
  onRequest(request: RequestView): Promise<boolean>
  handle(sealed: string, connect: (url: string) => Promise<{ connectionId: string }>): Promise<string>
}
export function withdraw(credential: Record<string, any>, options: { sign(id: string, on: { challenge: string; domain: string }): Promise<unknown>; post(url: string, body: unknown): Promise<unknown> }): Promise<unknown>
