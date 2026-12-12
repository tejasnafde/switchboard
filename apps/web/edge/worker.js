/**
 * Path-routing Cloudflare Worker for `web.switchboard.tn07.dev`.
 *
 * - `/api/*`, `/health`, `/.well-known/jwks.json` -> Cloud Run broker (adds `X-SB-Edge` secret
 *   so the broker trusts `CF-Connecting-IP` for rate limits, and rewrites `Location` headers).
 * - `/apk` -> preserves the existing 302 redirect to the newest Android APK release.
 * - Everything else -> Cloudflare Pages static build (`PAGES_ORIGIN`).
 *
 * Deployed manually by the owner/hub via `wrangler deploy` after configuring secrets.
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    // Preserve the existing /apk redirect on switchboard.tn07.dev (see INFRA.md).
    if (url.pathname === '/apk' || url.pathname === '/apk/') {
      const target = env.APK_REDIRECT_URL || 'https://github.com/tejasnafde/switchboard/releases/latest'
      return Response.redirect(target, 302)
    }

    const isBrokerPath =
      url.pathname.startsWith('/api/') || url.pathname === '/health' || url.pathname === '/.well-known/jwks.json'

    if (isBrokerPath) {
      const brokerOrigin = (env.BROKER_ORIGIN || '').replace(/\/$/, '')
      if (!brokerOrigin) {
        return new Response(JSON.stringify({ error: 'BROKER_ORIGIN not configured' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      const upstreamUrl = new URL(url.pathname + url.search, brokerOrigin)
      const headers = new Headers(request.headers)
      headers.set('Host', upstreamUrl.host)
      if (env.SWITCHBOARD_EDGE_SECRET) {
        headers.set('X-SB-Edge', env.SWITCHBOARD_EDGE_SECRET)
      }
      const upstreamReq = new Request(upstreamUrl.toString(), {
        method: request.method,
        headers,
        body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
        redirect: 'manual',
      })
      const upstreamRes = await fetch(upstreamReq)
      const resHeaders = new Headers(upstreamRes.headers)
      const loc = resHeaders.get('location')
      if (loc && loc.startsWith(brokerOrigin)) {
        resHeaders.set('location', loc.replace(brokerOrigin, url.origin))
      }
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: resHeaders,
      })
    }

    // Proxy static web app from Cloudflare Pages (SPA fallback handled by Pages).
    // Strip session credentials so the HttpOnly broker cookie never reaches Pages.
    const pagesOrigin = (env.PAGES_ORIGIN || 'https://switchboard-web.nafdetejas.workers.dev').replace(/\/$/, '')
    const pagesUrl = new URL(url.pathname + url.search, pagesOrigin)
    const pagesHeaders = new Headers(request.headers)
    pagesHeaders.delete('cookie')
    pagesHeaders.delete('authorization')
    pagesHeaders.set('Host', pagesUrl.host)
    return fetch(new Request(pagesUrl.toString(), { method: request.method, headers: pagesHeaders }))
  },
}
