import { createScheduledHandler } from './ingestion/scheduled.mts';

const scheduled = createScheduledHandler();

export default {
  async scheduled(controller, env) {
    await scheduled(controller, env);
  },
  fetch(request) {
    if (new URL(request.url).pathname !== '/health') {
      return new Response('Not Found', { status: 404 });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    return new Response(request.method === 'HEAD' ? null : '{"status":"ok"}', {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  },
} satisfies ExportedHandler<Env>;
