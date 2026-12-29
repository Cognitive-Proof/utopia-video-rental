import type { KeyObject } from 'node:crypto'

export type Peer = { did: string; kid: string; privateKey: KeyObject }
export function newPeer(): Peer
export function encrypt(message: unknown, from: Peer, to: string): string
export function decrypt(sealed: string, ours: Peer): { from: string; message: any }
export function toBase58(data: Uint8Array): string
export function fromBase58(value: string): Uint8Array
