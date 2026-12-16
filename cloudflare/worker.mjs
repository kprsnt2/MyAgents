// Cloudflare Workers entrypoint for MyAgents.
import { handleCloudRequest } from '../hub/cloud-handler.mjs';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return handleCloudRequest(request, env);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Static assets binding (ASSETS) not configured.', { status: 404 });
  },
};
