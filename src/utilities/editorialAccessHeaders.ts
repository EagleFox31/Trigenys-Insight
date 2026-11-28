type AccessTokenEnv = Readonly<Record<string, string | undefined>>

/**
 * Service-token headers for Cloudflare Access in front of the operator API.
 * Both values must be set together; otherwise no Access header is sent.
 */
export function cloudflareAccessHeaders(env: AccessTokenEnv = process.env): Record<string, string> {
  const clientId = env.EDITORIAL_OS_ACCESS_CLIENT_ID?.trim()
  const clientSecret = env.EDITORIAL_OS_ACCESS_CLIENT_SECRET?.trim()

  if (!clientId && !clientSecret) return {}
  if (!clientId || !clientSecret) {
    throw new Error(
      'Editorial OS Access service token is incomplete: set both EDITORIAL_OS_ACCESS_CLIENT_ID and EDITORIAL_OS_ACCESS_CLIENT_SECRET.',
    )
  }

  return { 'CF-Access-Client-Id': clientId, 'CF-Access-Client-Secret': clientSecret }
}
