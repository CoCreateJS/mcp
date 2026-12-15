import { randomUUID } from 'node:crypto';

const DEFAULT_PATH = '/mcp';
const MAX_BODY_BYTES = 1024 * 1024;
const PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_VERSIONS = new Set([
    '2025-03-26',
    '2025-06-18',
    '2025-11-25'
]);

function jsonRpcError(id, code, message) {
    return { jsonrpc: '2.0', id, error: { code, message } };
}

function jsonRpcResult(id, result) {
    return { jsonrpc: '2.0', id, result };
}

function sendJson(response, status, body, headers = {}) {
    if (response.writableEnded) return;
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...headers
    });
    response.end(body === undefined ? undefined : JSON.stringify(body));
}

async function readJson(request) {
    const rawBody = request.rawBody;
    if (!Buffer.isBuffer(rawBody))
        throw Object.assign(new Error('Request body is unavailable.'), { status: 400 });
    if (rawBody.length > MAX_BODY_BYTES)
        throw Object.assign(new Error('Request body exceeds 1 MiB.'), { status: 413 });

    try {
        return JSON.parse(rawBody.toString('utf8'));
    } catch {
        throw Object.assign(new Error('Request body must contain valid JSON.'), { status: 400 });
    }
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function authenticateApiKey(server, request, requestUrl) {
    const host = requestUrl.hostname;
    const configuredHost = server.host
        ? new URL(`https://${server.host}`).hostname
        : null;
    let organizationId = server.organizationId && configuredHost === host
        ? server.organizationId
        : undefined;
    if (!organizationId) {
        try { organizationId = await server.db.getOrganizationId({ host }); }
        catch {
            throw Object.assign(new Error('Organization not found for this host.'), { status: 404 });
        }
    }

    if (!organizationId)
        throw Object.assign(new Error('Organization not found for this host.'), { status: 404 });

    const apiKey = request.headers['x-api-key'];
    if (typeof apiKey !== 'string' || !apiKey.trim())
        throw Object.assign(new Error('An OAuth access token or X-Api-Key is required.'), { status: 401 });

    return {
        organizationId,
        host,
        apiKey,
        client: request.headers['mcp-client-name'] || 'mcp-client'
    };
}

function trustedAgentRequest(context, modelId) {
    return {
        organizationId: context.organizationId,
        host: context.host,
        ...(context.userId && { userId: context.userId }),
        ...(context.apiKey && { apiKey: context.apiKey }),
        ...((context.model_id || modelId) && {
            model_id: context.model_id || modelId
        })
    };
}

/** Normalize a provider envelope through the configured mcp workflow. */
async function normalizeAgentCall(server, message, context, options) {
    const callId = `mcp-${message.id ?? randomUUID()}`;
    const provider = options.provider || 'mcp';
    let normalized;

    if (typeof server.workflow?.execute === 'function') {
        const workflowRequest = {
            execute: 'workflow.mcp',
            organizationId: context.organizationId,
            host: context.host,
            ...(context.userId && { userId: context.userId }),
            ...(context.apiKey && { apiKey: context.apiKey }),
            mcp: [{ provider, request: message, callId }]
        };
        if (!await server.authorize.request(workflowRequest)) throw Object.assign(new Error('MCP workflow is not authorized.'), { code: 'AUTHORIZATION_DENIED' });
        normalized = await server.workflow.execute(workflowRequest, { send: false });
    } else {
        // Keep compatibility with deployments before the mcp workflow is seeded.
        const { name, arguments: args = {} } = message.params || {};
        normalized = {
            mcp: { agent: { calls: [{ id: callId, name, arguments: args }] } }
        };
    }

    if (normalized?.error?.length)
        throw new Error(normalized.error.join(', '));

    const call = normalized?.mcp?.agent?.calls?.[0];
    if (!call || typeof call.name !== 'string' || !isPlainObject(call.arguments))
        throw Object.assign(new Error('The MCP workflow did not return a valid Agent call.'), { code: -32602 });

    return {
        ...trustedAgentRequest(context, options.modelId),
        agent: {
            calls: [{
                id: call.id || callId,
                name: call.name,
                arguments: call.arguments
            }]
        }
    };
}

function mcpTool(definition) {
    if (!definition || typeof definition.name !== 'string' ||
        typeof definition.path !== 'string' || typeof definition.method !== 'string')
        throw new TypeError('Agent tools require a name, path, and method.');

    return {
        name: definition.name,
        description: definition.description || definition.name,
        inputSchema: definition.parameters || { type: 'object', properties: {} },
        _meta: {
            securitySchemes: [{ type: 'oauth2', scopes: ['mcp'] }]
        }
    };
}

function toolValue(result) {
    if (result?.error?.length)
        return { error: result.error };
    return result?.data ?? null;
}

function authenticationRequired(id, metadata, description = 'A valid OAuth access token is required.') {
    const challenge = `Bearer resource_metadata="${metadata}", scope="mcp", error="invalid_token", error_description="${description}"`;
    return jsonRpcResult(id, {
        content: [{ type: 'text', text: description }],
        _meta: { 'mcp/www_authenticate': [challenge] },
        isError: true
    });
}

/** Attach the MCP protocol adapter to an initialized CoCreate server. */
export function init(server, options = {}) {
    if (!server || server.mcp)
        throw new TypeError('An initialized CoCreate server without an MCP handler is required.');
    if (typeof server.agent?.execute !== 'function' ||
        typeof server.agent?.tools?.read !== 'function')
        throw new TypeError('CoCreate Agent must be initialized before MCP.');

    const path = options.path || DEFAULT_PATH;
    const allowedOrigins = new Set(options.allowedOrigins || []);

    async function toolsForContext(context) {
        const request = trustedAgentRequest(context, options.modelId);
        const response = await server.agent.tools.read(request);
        return response.data || [];
    }

    const handle = async (request, response, requestUrl) => {
        const origin = request.headers.origin;
        if (origin && !allowedOrigins.has(origin))
            return sendJson(response, 403, { error: 'Origin is not allowed.' });

        const corsHeaders = origin ? {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Api-Key, MCP-Protocol-Version',
            'Access-Control-Max-Age': '600',
            Vary: 'Origin'
        } : {};

        if (request.method === 'OPTIONS') {
            response.writeHead(204, { Allow: 'POST, GET, OPTIONS', ...corsHeaders });
            return response.end();
        }
        if (request.method === 'GET') {
            response.writeHead(405, { Allow: 'POST, OPTIONS', ...corsHeaders });
            return response.end();
        }
        if (request.method !== 'POST') {
            response.writeHead(405, { Allow: 'POST, GET, OPTIONS', ...corsHeaders });
            return response.end();
        }

        const acceptedTypes = (request.headers.accept || '').split(',').map(value => value.trim());
        if (!acceptedTypes.includes('application/json') ||
            !acceptedTypes.includes('text/event-stream'))
            return sendJson(response, 406, { error: 'Accept must include application/json and text/event-stream.' }, corsHeaders);

        let message;
        try {
            message = await readJson(request);
        } catch (error) {
            return sendJson(response, error.status || 400, { error: error.message });
        }

        if (!isPlainObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string')
            return sendJson(response, 400, jsonRpcError(message?.id ?? null, -32600, 'Invalid JSON-RPC request.'));

        const notification = !Object.hasOwn(message, 'id');
        let context;

        try {
            const bootstrap = ['initialize', 'notifications/initialized', 'ping'].includes(message.method);

            if (request.headers.authorization) {
                const resource = new URL(path, requestUrl.origin).toString();
                context = await server.oauth?.authenticate(request, { resource, scope: 'mcp', requestUrl });
            }

            if (!context && request.headers['x-api-key'])
                context = await authenticateApiKey(server, request, requestUrl);

            if (context?.apiKey) {
                const connectRequest = {
                    execute: 'mcp.connect',
                    organizationId: context.organizationId,
                    host: context.host,
                    ...(context.userId && { userId: context.userId }),
                    apiKey: context.apiKey
                };
                if (!await server.authorize.request(connectRequest)) throw Object.assign(new Error('MCP connection is not authorized.'), { code: 'AUTHORIZATION_DENIED' });
            } else if (!context && !bootstrap) {
                const metadata = new URL(`/.well-known/oauth-protected-resource${path}`, requestUrl.origin).toString();
                if (message.method === 'tools/call') {
                    if (notification) return sendJson(response, 202);
                    return sendJson(response, 200, authenticationRequired(message.id, metadata), {
                        'MCP-Protocol-Version': request.headers['mcp-protocol-version'] || PROTOCOL_VERSION,
                        ...corsHeaders
                    });
                }
                return sendJson(response, 401, notification ? undefined : jsonRpcError(message.id, -32001, 'A valid OAuth access token or API key is required.'), {
                    'WWW-Authenticate': `Bearer resource_metadata="${metadata}", scope="mcp"`,
                    ...corsHeaders
                });
            }
        } catch (error) {
            const status = error.status || (error.code === 'AUTHORIZATION_DENIED' ? 403 : 401);
            const metadata = new URL(`/.well-known/oauth-protected-resource${path}`, requestUrl.origin).toString();
            if (status === 401 && message.method === 'tools/call') {
                if (notification) return sendJson(response, 202);
                return sendJson(response, 200, authenticationRequired(message.id, metadata), {
                    'MCP-Protocol-Version': request.headers['mcp-protocol-version'] || PROTOCOL_VERSION,
                    ...corsHeaders
                });
            }
            return sendJson(response, status,
                notification ? undefined : jsonRpcError(message.id, -32001,
                    status === 403 ? 'MCP connection is not authorized.' : error.message), {
                    ...(status === 401 && { 'WWW-Authenticate': `Bearer resource_metadata="${metadata}", scope="mcp"` }),
                    ...corsHeaders
                });
        }

        let responseVersion = SUPPORTED_VERSIONS.has(request.headers['mcp-protocol-version'])
            ? request.headers['mcp-protocol-version']
            : PROTOCOL_VERSION;
        const respond = body => sendJson(response, 200, body, {
            'MCP-Protocol-Version': responseVersion,
            ...corsHeaders
        });

        try {
            if (message.method === 'initialize') {
                const requested = message.params?.protocolVersion;
                if (!SUPPORTED_VERSIONS.has(requested))
                    return respond(jsonRpcError(message.id, -32602, 'Unsupported MCP protocol version.'));

                responseVersion = requested;
                return respond(jsonRpcResult(message.id, {
                    protocolVersion: requested,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: 'cocreate-mcp', version: options.version || '1.0.0' }
                }));
            }
            if (message.method === 'notifications/initialized')
                return sendJson(response, 202);
            if (message.method === 'ping')
                return respond(jsonRpcResult(message.id, {}));

            if (!context) {
                const metadata = new URL(`/.well-known/oauth-protected-resource${path}`, requestUrl.origin).toString();
                if (message.method === 'tools/call') {
                    if (notification) return sendJson(response, 202);
                    return sendJson(response, 200, authenticationRequired(message.id, metadata), {
                        'MCP-Protocol-Version': responseVersion,
                        ...corsHeaders
                    });
                }
                return sendJson(response, 401, notification ? undefined : jsonRpcError(message.id, -32001, 'A valid OAuth access token or API key is required.'), {
                    'WWW-Authenticate': `Bearer resource_metadata="${metadata}", scope="mcp"`,
                    ...corsHeaders
                });
            }

            if (message.method === 'tools/list') {
                const definitions = await toolsForContext(context);
                return respond(jsonRpcResult(message.id, {
                    tools: definitions.map(mcpTool).sort((a, b) => a.name.localeCompare(b.name))
                }));
            }

            if (message.method === 'tools/call') {
                try {
                    const request = await normalizeAgentCall(server, message, context, options);
                    const call = request.agent.calls[0];
                    const definitions = await toolsForContext(context);
                    const definition = definitions.find(tool => tool.name === call.name);
                    if (!definition)
                        return respond(jsonRpcError(message.id, -32602, 'Unknown Agent tool.'));

                    const result = await server.agent.execute(request);
                    const operation = result.agent?.executionResults?.find(item => item.callId === call.id);
                    const value = operation
                        ? toolValue(operation)
                        : result.error?.length
                            ? { error: result.error }
                            : null;
                    const isError = Boolean(operation?.error?.length || result.agentStatus === 'error' || result.error?.length);
                    const toolResult = {
                        content: [{
                            type: 'text',
                            text: typeof value === 'string' ? value : JSON.stringify(value)
                        }],
                        isError
                    };
                    if (responseVersion !== '2025-03-26')
                        toolResult.structuredContent = value;

                    return respond(jsonRpcResult(message.id, toolResult));
                } catch (error) {
                    if (error.code === -32602)
                        return respond(jsonRpcError(message.id, error.code, error.message));
                    return respond(jsonRpcResult(message.id, {
                        content: [{ type: 'text', text: error.message || 'Agent execution failed.' }],
                        isError: true
                    }));
                }
            }

            if (notification) return sendJson(response, 202);
            return respond(jsonRpcError(message.id, -32601, 'Method not found.'));
        } catch (error) {
            if (!response.headersSent)
                return respond(jsonRpcError(message.id ?? null, -32603, error.message || 'MCP request failed.'));
            response.end();
        }
    };

    const mcp = {
        path,
        handle,
        tools: {
            list: async context => (await toolsForContext(context || {
                organizationId: server.organizationId,
                host: server.host
            })).map(mcpTool).sort((a, b) => a.name.localeCompare(b.name))
        },
        close() {
            if (server.mcp === mcp) delete server.mcp;
        }
    };
    server.mcp = mcp;
    return mcp;
}

export default { init };
