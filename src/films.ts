export type Film = {
  id: string
  title: string
  /** 0 for all ages. */
  minimumAge: 0 | 18
  minutes: number
  blurb: string
}

export const ADULT = 18

export const FILMS: Film[] = [
  { id: 'captain-biscuit', title: 'Captain Biscuit and the Missing Moon', minimumAge: 0, minutes: 94, blurb: 'The moon is gone. A small sea captain has crumbs, a rowing boat and a theory.' },
  { id: 'two-left-skis', title: 'Two Left Skis', minimumAge: 0, minutes: 88, blurb: 'A rental shop mix-up sends two strangers down the wrong mountain, slowly.' },
  { id: 'lighthouse-on-wheels', title: 'The Lighthouse on Wheels', minimumAge: 0, minutes: 102, blurb: 'The sea moved away, so the keeper went after it. In third gear.' },
  { id: 'doing-your-taxes', title: 'Doing Your Taxes', minimumAge: ADULT, minutes: 147, blurb: 'One table. One shoebox of receipts. No witnesses.' },
  { id: 'dealing-with-back-pain', title: 'Dealing with Back Pain', minimumAge: ADULT, minutes: 116, blurb: 'They only bent down to pick up a sock.' },
  { id: 'comparing-home-insurance', title: 'Comparing Home Insurance', minimumAge: ADULT, minutes: 131, blurb: 'Two quotes. One excess. They read the small print all night.' },
]

export const filmById = (id: unknown) => FILMS.find((film) => film.id === id)
