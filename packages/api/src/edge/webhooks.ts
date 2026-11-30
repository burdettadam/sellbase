import { createWebhooksApp } from '../webhooks.js';
import { deps } from './adapters.js';

declare const Deno: { serve(handler: (req: Request) => Response | Promise<Response>): void };

const d = deps();
try {
  // Open the first database connection during module initialization, before serving requests.
  await d.storeId();
} catch {
  // init deploys functions before creating the store. Keep serving and let
  // requests retry the uncached lookup and report their existing errors.
}
const app = createWebhooksApp(d);
Deno.serve(app.fetch);
