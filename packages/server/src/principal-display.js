/** Refuse characters that change or hide a sign-in's displayed scope. */
export function validatePrincipalDisplay(value) {
  if (typeof value === 'string' && /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(value)) {
    throw Object.assign(new Error('Folders, session ids and the Chroxy configuration path must not contain control or invisible characters.'), { code: 'INVALID_DISPLAY_CHARACTERS' })
  }
}
