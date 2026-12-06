import { platformAccessError } from '../platform.js';

const endpointFilter = pathname => ({ pathname, managedEndpoint: true });

/** Manage simple HTTP endpoints as database-backed CoCreate files. */
export function createRouteTool({ server }) {
  const db = server.db;
  return {
    name: 'manage_server_routes',
    handler: async ({ action, routePath, responseContent, contentType = 'text/plain' }, context = {}) => {
      const denied = platformAccessError(server, context?.organizationId);
      if (denied) return denied;
      if (!db?.execute) throw new Error('Database file storage is unavailable.');
      if (action === 'list') {
        const result = await db.execute({ execute: 'db.object.read', array: 'files', filter: { query: { managedEndpoint: true } } });
        const paths = (result?.object || []).map(file => file.pathname || file.path).filter(Boolean);
        return { success: true, routes: paths, count: paths.length };
      }
      if (!routePath || !routePath.startsWith('/') || routePath === '/') {
        return { success: false, error: 'routePath must be a named pathname beginning with /.' };
      }
      const pathname = routePath.replace(/\/$/, '') || '/';
      const existing = await db.execute({ execute: 'db.object.read', array: 'files', filter: { query: endpointFilter(pathname), limit: 1 } });
      const file = existing?.object?.[0];
      if (action === 'remove') {
        if (!file?.uuid) return { success: false, message: `Route "${routePath}" not found.` };
        const result = await db.execute({ execute: 'db.object.delete', array: 'files', object: [{ uuid: file.uuid }] });
        return { success: result?.success !== false, message: `Route "${routePath}" removed.` };
      }
      if (action !== 'add') return { success: false, error: `Invalid action: ${action}` };
      const body = typeof responseContent === 'object' && responseContent !== null ? JSON.stringify(responseContent) : String(responseContent ?? 'OK');
      const values = {
        ...(file || {}),
        host: ['*'], pathname, path: '/', directory: '/', name: pathname.slice(1),
        src: body, 'content-type': contentType, managedEndpoint: true
      };
      const result = await db.execute({
        execute: file?.uuid ? 'db.object.update' : 'db.object.create',
        array: 'files', object: [values]
      });
      return { success: result?.success !== false, message: `Route "${pathname}" saved as a CoCreate file.`, routePath: pathname };
    }
  };
}
