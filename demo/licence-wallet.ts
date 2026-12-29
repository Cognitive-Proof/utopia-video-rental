// A throwaway wallet with one driving licence, from a Ministry of its own, that answers OpenID4VP requests. For the tests.
import 'reflect-metadata'

import { AskarModule } from '@credo-ts/askar'
import { Agent, ConsoleLogger, DateOnly, Kms, LogLevel, MdocRecord, X509ExtendedKeyUsage, X509KeyUsage } from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { OpenId4VcModule } from '@credo-ts/openid4vc'
import { askarNodeJS } from '@openwallet-foundation/askar-nodejs'

import { MDL, MDL_NAMESPACE } from '../src/licence.ts'

export async function createLicenceWallet() {
  const agent = new Agent({
    config: { logger: new ConsoleLogger(LogLevel.Off), allowInsecureHttpUrls: true },
    dependencies: agentDependencies,
    modules: {
      askar: new AskarModule({ askar: askarNodeJS, store: { id: 'w', key: crypto.randomUUID(), database: { type: 'sqlite', config: { inMemory: true } } } }),
      openid4vc: new OpenId4VcModule({}),
    },
  })
  await agent.initialize()
  const p256 = async () => Kms.PublicJwk.fromPublicJwk((await agent.kms.createKey({ type: { kty: 'EC', crv: 'P-256' } })).publicJwk)
  const issuer = { commonName: 'Throwaway Ministry', countryName: 'UT' }
  const [rootKey, signerKey] = [await p256(), await p256()]
  const root = await agent.x509.createCertificate({
    authorityKey: rootKey,
    issuer,
    extensions: { basicConstraints: { ca: true, pathLenConstraint: 0, markAsCritical: true }, keyUsage: { usages: [X509KeyUsage.KeyCertSign], markAsCritical: true } },
  })
  const signer = await agent.x509.createCertificate({
    authorityKey: rootKey,
    subjectPublicKey: signerKey,
    issuer,
    subject: { commonName: 'Throwaway signer', countryName: 'UT' },
    extensions: { keyUsage: { usages: [X509KeyUsage.DigitalSignature], markAsCritical: true }, extendedKeyUsage: { usages: [X509ExtendedKeyUsage.MdlDs], markAsCritical: true } },
  })
  signer.keyId = signerKey.keyId

  const api = agent.modules.openid4vc.holder
  return {
    rootPem: root.toString('pem'),
    /** Replaces the licence it has. */
    async hold(over18: boolean) {
      for (const old of await agent.mdoc.getAll()) await agent.mdoc.deleteById(old.id)
      const key = await p256()
      const mdoc = await agent.mdoc.sign({
        docType: MDL,
        namespaces: { [MDL_NAMESPACE]: { family_name: 'Starling', birth_date: new DateOnly(over18 ? '1990-05-17' : '2015-05-17'), age_over_18: over18 } },
        holderKey: key,
        issuerCertificate: signer,
        validityInfo: { validUntil: new Date(Date.now() + 86_400_000) },
      })
      mdoc.deviceKeyId = key.keyId
      await agent.mdoc.store({ record: MdocRecord.fromMdoc(mdoc) })
    },
    /** Answers a link, and returns what the request asked for. */
    async answer(link: string, { decline = false } = {}) {
      const resolved = await api.resolveOpenId4VpAuthorizationRequest(link)
      const { authorizationRequestPayload, dcql } = resolved
      if (decline) await api.declineOpenId4VpAuthorizationRequest({ authorizationRequestPayload })
      else await api.acceptOpenId4VpAuthorizationRequest({ authorizationRequestPayload, dcql: { credentials: api.selectCredentialsForDcqlRequest(dcql!.queryResult) } }).catch(() => undefined)
      return (authorizationRequestPayload as { dcql_query: { credentials: { claims: { path: string[] }[] }[] } }).dcql_query.credentials
    },
    close: () => agent.shutdown(),
  }
}
