/********************************************************************************
 * Copyright (C) 2026 CoCreate and Contributors.
 *
 * Licensed under GNU AGPLv3.
 ********************************************************************************/

/**
 * Creates the bridge to server.api.send(data).
 *
 * The authenticated organization and host are captured per AI session and
 * written after model-provided values so they cannot be overridden.
 *
 * @param {Object} options
 * @param {Object} options.server - CoCreateServer instance
 * @param {string} options.organizationId - Authenticated request organization
 * @param {string} [options.host] - Authenticated request host
 * @returns {Object} API tool definition
 * @private
 * @environment server
 */
export function createApiTool({ server, organizationId, host }) {
  return {
    name: 'execute_server_api',

    handler: async (input = {}) => {
      if (typeof organizationId !== 'string' || !organizationId.trim()) {
        return { success: false, error: 'An authenticated organizationId is required for API calls.' };
      }
      const api = server.api;
      if (typeof api?.send !== 'function') {
        throw new Error('The CoCreate server API capability is not initialized.');
      }
      const {
        organizationId: _ignoredOrganizationId,
        host: _ignoredHost,
        ...apiPayload
      } = input;

      return api.send({
        ...apiPayload,
        organizationId,
        host
      });
    }
  };
}
