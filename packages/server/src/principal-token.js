/** Reserved credential-class marker; recognition does not depend on a stored record. */
export const PRINCIPAL_TOKEN_PREFIX = 'chroxy_principal_'

export function isPrincipalToken(token) {
  return typeof token === 'string' && token.startsWith(PRINCIPAL_TOKEN_PREFIX)
}
