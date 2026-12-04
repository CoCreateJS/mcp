const platformTools = new Set([
  'read_local_file', 'edit_local_file', 'write_local_file',
  'git_project', 'coc', 'execute_command', 'request_server_file',
  'manage_server_storage', 'manage_server_routes',
  'manage_server_autoscaler', 'manage_server_cluster', 'send_server_message'
]);

/** Match trusted request scope against the running server's organization. */
export function isPlatformOrganization(server, organizationId) {
  return typeof organizationId === 'string' && organizationId.trim().length > 0 &&
    typeof server?.organizationId === 'string' && organizationId === server.organizationId;
}

export function platformAccessError(server, organizationId) {
  if (isPlatformOrganization(server, organizationId)) return;
  return {
    success: false,
    error: 'Unauthorized: local filesystem, Git, CLI, and server control access is restricted to the platform organization.'
  };
}

export function isToolAvailable(server, organizationId, name) {
  return !platformTools.has(name) || isPlatformOrganization(server, organizationId);
}

/** Tenant project tools default to CRUD; an explicit local target is denied. */
export function projectStorageTarget(server, organizationId, requested, fallback) {
  return requested ?? (isPlatformOrganization(server, organizationId) ? fallback : 'virtual');
}

/** Only registered custom tools may run; native SDK capabilities stay disabled. */
export function createPermissionHandler(server, organizationId, tools) {
  const registered = new Set(tools.map(tool => tool.name));
  return async permission => {
    if (typeof organizationId === 'string' && organizationId.trim() &&
        permission?.managedApprovalRequired !== true && permission?.kind === 'custom-tool' &&
        registered.has(permission.toolName) && isToolAvailable(server, organizationId, permission.toolName)) {
      return { kind: 'approve-once' };
    }
    return { kind: 'reject', feedback: 'Only the configured, authorized CoCreate tools may run in this session.' };
  };
}
