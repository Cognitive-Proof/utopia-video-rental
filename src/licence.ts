// Is this person 18 or over? Asks a mobile driving licence (ISO 18013-5 mDL) over OpenID4VP, for `age_over_18` and nothing
// else. Credo checks that the licence leads to the Ministry's root, is in date, and is shown by the device it was issued to.
import 'reflect-metadata'

import { AskarModule } from '@credo-ts/askar'
import { Agent, ConsoleLogger, LogLevel, type MdocDeviceResponse, X509Module } from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import {
  OpenId4VcModule,
  type OpenId4VcVerificationSessionStateChangedEvent,
  OpenId4VcVerificationSessionState as State,
  OpenId4VcVerifierEvents,
} from '@credo-ts/openid4vc'
import { askarNodeJS } from '@openwallet-foundation/askar-nodejs'
import type { Express } from 'express'

export const MDL = 'org.iso.18013.5.1.mDL'
export const MDL_NAMESPACE = 'org.iso.18013.5.1'
export const CHECK_MINUTES = 5

/** `refused`: the licence is good and says no. `failed`: declined, or something didn't check out. */
export type AgeResult = 'adult' | 'refused' | 'failed'
export type LicenceCheck = {
  /** An `openid4vp://` link, for a QR code. */
  start(): Promise<{ id: string; link: string }>
  forget(id: string): Promise<void>
  close(): Promise<void>
}

export async function openLicenceCheck(options: {
  app: Express
  publicUrl: string
  rootPem: string
  onResult: (id: string, result: AgeResult) => Promise<void>
}): Promise<LicenceCheck> {
  const { publicUrl } = options
  const agent = new Agent({
    // Its log could quote what a licence says
    config: { logger: new ConsoleLogger(LogLevel.Off), allowInsecureHttpUrls: publicUrl.startsWith('http://') },
    dependencies: agentDependencies,
    modules: {
      // In memory: a check lasts minutes, and a restart only means scanning again
      askar: new AskarModule({ askar: askarNodeJS, store: { id: 'licence', key: crypto.randomUUID(), database: { type: 'sqlite', config: { inMemory: true } } } }),
      x509: new X509Module({ trustedCertificates: [options.rootPem] }),
      openid4vc: new OpenId4VcModule({
        app: options.app,
        verifier: { baseUrl: `${publicUrl}/oid4vp`, authorizationRequestExpirationInSeconds: CHECK_MINUTES * 60 },
      }),
    },
  })
  await agent.initialize()
  const api = agent.modules.openid4vc.verifier!
  const { verifierId } = await api.createVerifier({ clientMetadata: { client_name: 'Utopia Video Rental' } })
  // Signs the requests, so that nobody can change one on the way. It is new at each start and says nothing of who we are
  const { did } = (await agent.dids.create({ method: 'key', options: { createKey: { type: { kty: 'EC', crv: 'P-256' } } } })).didState
  if (!did) throw new Error('could not make a key to sign requests with')
  const didUrl = `${did}#${did.slice('did:key:'.length)}`

  const forget = (id: string) => api.deleteVerificationSessionById(id).catch(() => undefined)

  agent.events.on<OpenId4VcVerificationSessionStateChangedEvent>(OpenId4VcVerifierEvents.VerificationSessionStateChanged, ({ payload }) => {
    const { id } = payload.verificationSession
    let result: AgeResult
    if (payload.state === State.ResponseVerified) {
      const [licence, ...more] = [payload.verifiedAuthorizationResponse.dcql?.presentations.licence].flat() as (MdocDeviceResponse | undefined)[]
      // What the Ministry signed. A device can add claims of its own, and those are in `deviceClaims`
      const over = more.length ? undefined : licence?.issuerClaims[MDL]?.[MDL_NAMESPACE]?.age_over_18
      result = over === true ? 'adult' : over === false ? 'refused' : 'failed'
    } else if (payload.state === State.Error) result = 'failed'
    else return
    options.onResult(id, result).catch((error) => console.error(`could not note an age check: ${(error as Error)?.name}`))
  })

  return {
    async start() {
      const { authorizationRequest, verificationSession } = await api.createAuthorizationRequest({
        verifierId,
        requestSigner: { method: 'did', didUrl },
        responseMode: 'direct_post.jwt',
        version: 'v1',
        dcql: {
          query: {
            credentials: [
              { id: 'licence', format: 'mso_mdoc', meta: { doctype_value: MDL }, claims: [{ path: [MDL_NAMESPACE, 'age_over_18'], intent_to_retain: false }] },
            ],
          },
        },
      })
      return { id: verificationSession.id, link: authorizationRequest }
    },
    forget,
    close: () => agent.shutdown(),
  }
}
