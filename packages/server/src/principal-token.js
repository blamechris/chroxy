/** Reserved marker for otherwise unrecognized credentials; existing token classes take precedence. */
export const PRINCIPAL_TOKEN_PREFIX = 'chroxy_principal_'

export function isPrincipalToken(token) {
  return typeof token === 'string' && token.startsWith(PRINCIPAL_TOKEN_PREFIX)
}
