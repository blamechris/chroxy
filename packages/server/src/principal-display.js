import { printableAuditField } from './principal-audit-reader.js'

const REFUSED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\u{1D159}]/u
// Spaces at either end of a path part look the same as no space.
const EDGE_SPACE = /(?:^|\/)\s|\s(?:\/|$)/u

// Scripts whose ordinary spelling uses the two joiners (U+200C, U+200D).
const JOINING = ['Arabic', 'Syriac', 'Mongolian', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala', 'Khmer', 'Myanmar']
  .map((script) => `\\p{Script=${script}}`).join('')
const ORDINARY_JOINERS = new RegExp([
  `(?<=[${JOINING}]\\p{Mn}*)[\\u200C\\u200D](?=[${JOINING}])`,
  // An older Malayalam spelling ends a word with the joiner.
  '(?<=\\p{Script=Malayalam}\\u0D4D)\\u200D',
].join('|'), 'gu')
// Only complete standard emoji. ©, ® and ™ look the same with and without a selector.
const EMOJI = /(?![©®™])\p{RGI_Emoji}/gv

/** Refuse characters that change or hide a sign-in's displayed scope; allow joiners where ordinary words and emoji need them. */
export function validatePrincipalDisplay(value) {
  if (typeof value === 'string' && (REFUSED.test(value.replace(EMOJI, '_').replace(ORDINARY_JOINERS, '')) || EDGE_SPACE.test(value))) {
    throw Object.assign(new Error('Folders, session ids and the Chroxy configuration path must not contain control or invisible characters, or names that start or end with a space.'), { code: 'INVALID_DISPLAY_CHARACTERS' })
  }
}

/** Keep an accepted value exact; strip anything else for display. */
export function shownPrincipalValue(value) {
  try { validatePrincipalDisplay(value); return value } catch { return printableAuditField(value) }
}
