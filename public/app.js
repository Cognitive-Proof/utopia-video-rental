const $ = (id) => document.getElementById(id)
const dialog = $('dialog')

async function call(method, url, body) {
  const response = await fetch(url, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) })
  const answer = response.status === 204 ? null : await response.json().catch(() => null)
  if (!response.ok) throw Object.assign(new Error(answer?.error ?? 'Something went wrong on our side.'), { status: response.status })
  return answer
}
function element(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}
const dayText = (date) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })

// ---- The shelves ----

function box(film) {
  const item = element('li')
  const button = element('button', 'box')
  button.type = 'button'
  const cover = element('img')
  cover.src = `/covers/${film.id}.svg`
  cover.alt = ''
  const label = element('span', 'label')
  const foot = element('span', 'foot')
  foot.append(element('span', '', `${film.minutes} min`), element('span', 'reserve', 'Reserve'))
  label.append(element('span', 'title', film.title), element('span', 'blurb', film.blurb), foot)
  button.append(cover, label)
  button.addEventListener('click', () => reserve(film))
  item.append(button)
  return item
}
function held(reservation) {
  const item = element('li')
  const cancel = element('button', 'link', 'Cancel')
  cancel.type = 'button'
  cancel.setAttribute('aria-label', `Cancel ${reservation.title}`)
  cancel.addEventListener('click', async () => {
    cancel.disabled = true
    await call('DELETE', `/api/reservations/${reservation.id}`).catch(() => undefined)
    await refresh()
  })
  item.append(element('span', 'title', reservation.title), element('span', 'code', reservation.code), element('span', '', `until ${dayText(reservation.pickupUntil)}`), cancel)
  return item
}

let closing
async function refresh() {
  const { films, adult, reservations } = await call('GET', '/api/shelf')
  $('shelf').replaceChildren(...films.map(box))
  $('held').hidden = !reservations.length
  $('held-list').replaceChildren(...reservations.map(held))
  $('curtain').hidden = Boolean(adult)
  $('room').hidden = !adult
  $('adult-shelf').replaceChildren(...(adult?.films ?? []).map(box))
  clearTimeout(closing)
  if (adult) {
    const until = new Date(adult.until)
    $('until').dateTime = adult.until
    $('until').textContent = until.toLocaleTimeString('en', { hour: 'numeric', minute: '2-digit' })
    closing = setTimeout(refresh, until - Date.now() + 1000)
  }
}

// ---- Asking a wallet. One thing at a time: `current` is what the dialog is about ----

let current

function show({ title, text, status = '', scan, result, again, close = 'Cancel' }) {
  $('dialog-title').textContent = title
  $('dialog-text').textContent = text
  $('status').textContent = status
  $('scan').hidden = !scan
  if (scan) {
    $('qr').src = scan.qr
    $('link').value = scan.link
    $('copy').textContent = 'Copy link'
  }
  $('result').hidden = !result
  if (result) {
    $('code').textContent = result.code
    $('where').textContent = result.pickupPlace
    $('when').textContent = dayText(result.pickupUntil)
  }
  $('again').hidden = !again
  $('close').textContent = close
  if (!dialog.open) dialog.showModal()
}

/** `begin` gets the link, `look` how far it is, `stop` ends it, and `seen` shows a state: true once there is no more to wait for. */
async function ask({ title, text, begin, look, stop, seen }) {
  const mine = (current = { stop: undefined, again: () => ask({ title, text, begin, look, stop, seen }) })
  show({ title, text, status: 'Getting a code…' })
  try {
    const started = await begin()
    mine.stop = () => stop(started)
    // Closed meanwhile
    if (current !== mine) return void mine.stop()
    show({ title, text, scan: started, status: 'Waiting for your wallet.' })
    while (current === mine) {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      if (current !== mine) return
      // A dropped connection is no answer: ask again
      const now = await look(started).catch((error) => (error.status ? Promise.reject(error) : undefined))
      if (current !== mine || !now) continue
      if (await seen(now)) {
        mine.stop = undefined
        return
      }
    }
  } catch (error) {
    if (current !== mine) return
    mine.stop = undefined
    show({ title, text: error.message, again: true, close: 'Close' })
  }
}

function reserve(film) {
  const title = film.title
  const over = (text) => (show({ title, text, again: true, close: 'Close' }), true)
  return ask({
    title,
    text: 'Scan this with your wallet and accept the reservation. The film is yours to collect once it is in your wallet.',
    begin: () => call('POST', '/api/reservations', { film: film.id }),
    look: ({ id }) => call('GET', `/api/reservations/${id}`),
    stop: ({ id }) => call('DELETE', `/api/reservations/${id}`).catch(() => undefined),
    async seen(now) {
      if (now.state === 'waiting') return false
      if (now.state === 'connected') {
        $('status').textContent = 'Your wallet has the offer. Accept it there.'
        return false
      }
      if (now.state === 'declined') return over('You declined it in your wallet, so nothing is reserved.')
      if (now.state !== 'reserved') return over(now.state === 'expired' ? 'The code ran out before your wallet answered. Nothing is reserved.' : 'Your wallet could not take the reservation, so nothing is reserved.')
      show({ title, text: 'Reserved. Say this code at the counter. It is in your wallet too.', result: now, close: 'Done' })
      await refresh()
      return true
    },
  })
}

function enter() {
  const title = 'Prove you’re 18 or over'
  const over = (text) => (show({ title, text, again: true, close: 'Close' }), true)
  return ask({
    title,
    text: 'Scan this with the wallet that holds your Utopia driving licence. It shares whether you are 18 or over, and nothing else about you.',
    begin: () => call('POST', '/api/adult'),
    look: () => call('GET', '/api/adult'),
    stop: () => call('DELETE', '/api/adult?check').catch(() => undefined),
    async seen({ state }) {
      if (state === 'waiting') return false
      if (state === 'refused') return over('Your licence says you’re under 18. The films up front are for everybody.')
      if (state === 'expired') return over('The code ran out before your wallet answered.')
      if (state === 'failed') return over('That didn’t work. Either you said no in your wallet, or it isn’t a licence from the Utopia Ministry of Transportation.')
      dialog.close()
      await refresh()
      $('room').scrollIntoView({ block: 'start' })
      return true
    },
  })
}

$('enter').addEventListener('click', enter)
$('leave').addEventListener('click', async () => {
  await call('DELETE', '/api/adult').catch(() => undefined)
  await refresh()
})
$('again').addEventListener('click', () => current?.again())
$('close').addEventListener('click', () => dialog.close())
dialog.addEventListener('close', () => {
  const { stop } = current ?? {}
  current = undefined
  stop?.()
})
$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('link').value)
    $('copy').textContent = 'Copied'
  } catch {
    $('link').select()
    $('status').textContent = 'Press Ctrl+C or ⌘C to copy the link.'
  }
})

refresh().catch(() => $('shelf').replaceChildren(element('li', '', 'The shelves didn’t load. Reload the page to try again.')))
