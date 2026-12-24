import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { PstackRegistry } from '../skills/pstack-registry.js';
import type { ClientOrigin, ITaskStore } from '../types.js';

export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function registerPstackTools(
  server: McpServer, registry: PstackRegistry | undefined, store: ITaskStore | undefined, origin: ClientOrigin
) {
  if (!registry?.isAvailable() || !store) return;

  function audited<Shape extends z.ZodRawShape>(action: string, shape: Shape) {
    return z.object(shape).refine(() => {
      store!.appendAuditLog({ origin, actor: origin, action, detail: {} });
      return true;
    }, { when: () => true });
  }

  function result(read: () => unknown) {
    try {
      return { content: [{ type: 'text' as const, text: JSON.stringify(read()) }] };
    } catch {
      return { isError: true, content: [{ type: 'text' as const, text: 'Invalid or inaccessible pstack document' }] };
    }
  }

  server.registerTool('pstack_route', {
    description: 'Resolve a pstack query or named workflow to local guide and playbook paths.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: audited('pstack_route', {
      query: z.string().optional(), workflow: z.string().optional(), includeCatalog: z.boolean().optional(),
    }),
  }, ({ query, workflow, includeCatalog }) => result(() => ({
    available: true, runtimes: registry.getSummary().runtimes, matchedFiles: registry.route({ query, workflow }),
    ...(includeCatalog ? { catalog: registry.readFile('catalog.md', 32000).content } : {}),
  })));

  server.registerTool('pstack_read', {
    description: 'Read a pstack document by relative path, including guides, playbooks and roles.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: audited('pstack_read', {
      path: z.string().min(1), maxChars: z.number().int().min(1000).max(32000).default(12000),
    }),
  }, ({ path, maxChars }) => result(() => registry.readFile(path, maxChars)));
}
