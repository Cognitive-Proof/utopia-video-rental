// A visitor's browser session, and the adult session that a driving licence opens in it.
import { createHash, randomBytes } from 'node:crypto'

import type { Request, Response } from 'express'
import type { Db } from 'mongodb'

import { type AgeResult, CHECK_MINUTES, type LicenceCheck } from './licence.ts'
import { TooBusyError } from './tickets.ts'

export const ADULT_MINUTES = 30
const SESSION_DAYS = 4 // a reservation can be picked up for 3
const MAX_CHECKS = 200
const COOKIE = 'films_session'

type Session = { _id: string; adultUntil?: Date; expiresAt: Date }
type Check = { session: string; link: string; state: 'waiting' | AgeResult; expiresAt: number }

export class Sessions {
  readonly #sessions
  /** By session. In memory, like the licence check itself. */
  readonly #checks = new Map<string, Check & { id: string }>()
  #licence!: LicenceCheck

  constructor(db: Db, private readonly secure: boolean, private readonly now: () => number = Date.now) {
    this.#sessions = db.collection<Session>('sessions')
  }
  async init(licence: LicenceCheck) {
    this.#licence = licence
    await this.#sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
  }

  /** The database has a hash: reading it doesn't give anybody's session away. */
  read(req: Request): string | undefined {
    const value = new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{43})(?:;|$)`).exec(req.headers.cookie ?? '')?.[1]
    return value && createHash('sha256').update(value).digest('base64url')
  }
  readOrStart(req: Request, res: Response): string {
    const known = this.read(req)
    if (known) return known
    const value = randomBytes(32).toString('base64url')
    res.cookie(COOKIE, value, { httpOnly: true, sameSite: 'lax', secure: this.secure, maxAge: SESSION_DAYS * 86_400_000 })
    return createHash('sha256').update(value).digest('base64url')
  }

  async adultUntil(session: string | undefined): Promise<Date | undefined> {
    const until = session && (await this.#sessions.findOne({ _id: session }))?.adultUntil
    return until && until.getTime() > this.now() ? until : undefined
  }
  async leaveAdult(session: string) {
    await this.stopCheck(session)
    await this.#sessions.updateOne({ _id: session }, { $unset: { adultUntil: '' } })
  }

  async startCheck(session: string) {
    await this.stopCheck(session)
    if (this.#checks.size >= MAX_CHECKS) throw new TooBusyError()
    const { id, link } = await this.#licence.start()
    const check = { id, session, link, state: 'waiting' as const, expiresAt: this.now() + CHECK_MINUTES * 60_000 }
    this.#checks.set(session, check)
    return check
  }
  check(session: string | undefined) {
    const check = session ? this.#checks.get(session) : undefined
    return check && check.expiresAt > this.now() ? check : undefined
  }
  async stopCheck(session: string) {
    const check = this.#checks.get(session)
    this.#checks.delete(session)
    if (check) await this.#licence.forget(check.id)
  }
  /** From the licence check. What it showed is dropped, whatever the outcome: only when the adult session ends is kept. */
  async onResult(id: string, result: AgeResult) {
    const check = [...this.#checks.values()].find((c) => c.id === id)
    try {
      if (!check || check.state !== 'waiting' || check.expiresAt <= this.now()) return
      if (result === 'adult') {
        const now = this.now()
        await this.#sessions.updateOne(
          { _id: check.session },
          { $set: { adultUntil: new Date(now + ADULT_MINUTES * 60_000), expiresAt: new Date(now + SESSION_DAYS * 86_400_000) } },
          { upsert: true },
        )
      }
      check.state = result
    } finally {
      await this.#licence.forget(id)
    }
  }
  async sweep() {
    for (const check of [...this.#checks.values()]) if (check.expiresAt <= this.now()) await this.stopCheck(check.session)
  }
}
