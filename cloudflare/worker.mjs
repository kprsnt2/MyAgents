// Cloudflare Workers entrypoint for MyAgents.
import { handleCloudRequest } from '../hub/cloud-handler.mjs';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleCloudRequest(request, env);
      } catch (err) {
        return new Response(JSON.stringify({ error: err?.message || 'Internal worker error' }), {
          status: 500,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
    }
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status === 404 && !/\.[a-z0-9]+$/i.test(url.pathname)) {
        return env.ASSETS.fetch(new Request(new URL('/index.html', url.origin), request));
      }
      return assetRes;
    }
    return new Response('Static assets binding (ASSETS) not configured.', { status: 404 });
  },
};
