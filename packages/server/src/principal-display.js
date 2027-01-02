const REFUSED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\u{1D159}]/u
// Spaces at either end of a path part look the same as no space.
const EDGE_SPACE = /(?:^|\/)\s|\s(?:\/|$)/u

// Scripts whose ordinary spelling uses the two joiners (U+200C, U+200D).
const JOINING = ['Arabic', 'Syriac', 'Mongolian', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala', 'Khmer', 'Myanmar']
  .map((script) => `\\p{Script=${script}}`).join('')
const ORDINARY_JOINERS = new RegExp([
  `(?<=[${JOINING}]\\p{Mn}*)[\\u200C\\u200D](?=[${JOINING}])`,
  '(?<=[\\p{Extended_Pictographic}\\p{Emoji_Modifier}]\\uFE0F?)\\u200D(?=\\p{Extended_Pictographic})',
  '(?<=\\p{Extended_Pictographic})\\uFE0F',
  '(?<=[0-9#*])\\uFE0F(?=\\u20E3)',
].join('|'), 'gu')

/** Refuse characters that change or hide a sign-in's displayed scope; allow joiners where ordinary words and emoji need them. */
export function validatePrincipalDisplay(value) {
  if (typeof value === 'string' && (REFUSED.test(value.replace(ORDINARY_JOINERS, '')) || EDGE_SPACE.test(value))) {
    throw Object.assign(new Error('Folders, session ids and the Chroxy configuration path must not contain control or invisible characters, or names that start or end with a space.'), { code: 'INVALID_DISPLAY_CHARACTERS' })
  }
}
