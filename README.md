# Utopia Video Rental

A video rental shop for [Utopia World](https://utopia-world.dev), a fictional country for testing credential services.
People reserve a film with their wallet, or let their agent do it. Three films are for everybody. Three more, with adult
themes such as “Doing Your Taxes”, are in the back room, for those who prove that they are 18 or over.

There are no real films, and nothing is paid.

## What happens

**A film for all ages.** Click it and scan the QR code, or copy the link. The store offers your wallet a
`FilmReservationCredential` over DIDComm v2. Accepting it is what reserves the film. The page and the credential have the
same pickup code. Cancelling on the page revokes the credential.

**The back room.** The page asks for the Ministry of Transportation's driving licence (ISO 18013-5 mDL) over OpenID4VP, and
only for `age_over_18`: no name, address or date of birth. That opens an adult session in that browser for 30 minutes, in
which the other films show and can be reserved in the same way. Until then the page isn't told their titles.

**Through an agent.** As worked out in [utopia-meatwad](https://github.com/Cognitive-Proof/utopia-meatwad). The agent asks,
but only the person can agree:

1. The agent asks for a film, with a signed request, and gets an invitation that the store has signed.
2. It passes that on, encrypted, to the person's wallet, which checks it and shows the store's terms.
3. The person countersigns the terms. For an adult film the store then asks for the date of birth on their Citizen Card,
   held by the same key. The [verifier](https://verify.utopia-world.dev) checks the card, and the store drops it.
4. The agent makes the reservation, once. The person gets a signed receipt, and can withdraw until the pickup.

`/agents` explains this to people and [`/llms.txt`](public/llms.txt) to agents.

## Run it

```bash
export NODE_AUTH_TOKEN=…        # a GitHub token (classic) with read:packages, for the DIDComm kit
npm install
npm run db                      # MongoDB on 27113
npm run dev                     # http://localhost:4113
```

The store signs as `did:web:films.utopia-world.dev`, wherever it runs, since its credential types live there. So tell a wallet
where that host is:

```bash
OWT_HOSTS=films.utopia-world.dev=http://localhost:4113 OWT_BIND=127.0.0.1:7070 cargo run -p owt-wallet   # Open Wallet
```

It takes licences from the live Ministry (`config/utopia-dmv-iaca.pem`). For one on this computer, save its root with
`curl localhost:3000/utopia-iaca.pem` and set `LICENCE_ROOT` to that file. Settings are in [.env.example](.env.example); in
production all but `ISSUER_CERTS`, `LICENCE_ROOT` and `PORT` must be set.

## Test it

```bash
npm test                        # needs npm run db; makes and drops its own databases
```

`tests/people.test.ts` uses real wallets and a real mobile licence, from a Ministry made for the run. `tests/agents.test.ts`
uses the real verifier, Citizen Card and registry, and needs `credential-verifying-service-v2`, `citizenship-registry-trqp`
(built) and `utopia-citizenship` beside this repository. Without them, the two tests with a card are skipped.

## Where things are

| | |
|---|---|
| `src/app.ts` | The whole HTTP surface |
| `src/licence.ts`, `src/sessions.ts` | The age check, and the adult session that it opens |
| `src/tickets.ts` | Reservations that people make |
| `src/agents/` | Reservations through agents: `store.mjs` and `terms.mjs` are from utopia-meatwad |
| `demo/` | The agent's and the person's side, for the tests. Not in the Docker image |
| `vocab/` | The credential types, published at `/contexts/…` and `/shapes/…` |

## What it keeps

- **Of a licence:** nothing but when the adult session ends. The answer is in memory until it is checked.
- **Of a Citizen Card:** nothing. Of an agent's reservation, the countersigned terms, for 30 days after the last pickup day.
- **Of a reservation made on the page:** the film, the code and a hash of the browser's cookie, for 4 days. MongoDB deletes them.

## Limits

- **One instance.** Agents' reservations, used nonces and open age checks are in memory. A restart loses them, so an agent's
  pickup code then means nothing to the store. Reservations made on the page are in MongoDB and survive.
- **No counter, on purpose.** This is a test store, so it ends at the reservation: nobody collects a film, and no page takes
  the pickup codes.
- **The adult session is the browser's.** The licence and the wallet that takes the film can be different people's, and
  somebody over 18 could scan a code for somebody who isn't. The agent's way ties both to one key.
- **Who is asking.** Requests for a licence are signed with a key that is new at each start, so a wallet shows the store's
  name only as its own claim. A certificate that wallets trust for verifiers would fix that.
- **Agents sign in** with the signatures of Web Bot Auth, but are known by their `did:key`, not by a published key directory.
- **Passing the invitation on** is up to the agent. The Delegation Service, which is planned to do it, can't yet, and no
  released wallet can countersign terms: so far only the test wallet does.

## License

Apache License 2.0. See [LICENSE](LICENSE). The font is Archivo, under the
[SIL Open Font License](public/archivo-LICENSE.txt).
