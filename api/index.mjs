// Vercel Serverless Function entrypoint for MyAgents.
import { handleCloudRequest } from '../hub/cloud-handler.mjs';

export const config = {
  maxDuration: 60,
};

async function readBodyBuffer(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks = [];
  for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

export default async function handler(req, res) {
  try {
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
    const url = `${proto}://${host}${req.url || '/'}`;
    const body = await readBodyBuffer(req);

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers || {})) {
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else if (v !== undefined) {
        headers.set(k, String(v));
      }
    }

    const webReq = new Request(url, {
      method: req.method,
      headers,
      body,
    });

    const webRes = await handleCloudRequest(webReq, process.env);
    res.statusCode = webRes.status;
    webRes.headers.forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie') {
        const prev = res.getHeader('set-cookie');
        res.setHeader('set-cookie', prev ? [...(Array.isArray(prev) ? prev : [prev]), value] : [value]);
      } else {
        res.setHeader(key, value);
      }
    });
    const buf = Buffer.from(await webRes.arrayBuffer());
    res.end(buf);
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: err.message || 'Internal server error' }));
  }
}
