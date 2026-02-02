#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    CallToolRequestSchema,
    ListResourcesRequestSchema,
    ListToolsRequestSchema,
    ReadResourceRequestSchema,
    ErrorCode,
    McpError,
} from "@modelcontextprotocol/sdk/types.js";
import PocketBase from "pocketbase";

const PB_URL = process.env.POCKETBASE_URL || "http://127.0.0.1:8090";
const PB_EMAIL = process.env.POCKETBASE_EMAIL;
const PB_PASSWORD = process.env.POCKETBASE_PASSWORD;

const pb = new PocketBase(PB_URL);

// Disable auto cancellation to allow long running requests if needed, 
// though generally not needed for PB.
pb.autoCancellation(false);

const server = new Server(
    {
        name: "pocketbase-mcp",
        version: "1.0.0",
    },
    {
        capabilities: {
            resources: {},
            tools: {},
        },
    }
);

/**
 * Helper to authenticate if credentials are provided
 */
async function ensureAuth() {
    if (PB_EMAIL && PB_PASSWORD && !pb.authStore.isValid) {
        try {
            await pb.admins.authWithPassword(PB_EMAIL, PB_PASSWORD);
            console.error(`Authenticated as admin: ${PB_EMAIL}`);
        } catch (err: any) {
            console.error(`Authentication failed: ${err.message}`);
            // Proceeding anyway, as some public data might be accessible
        }
    }
}

/**
 * Resources
 */
server.setRequestHandler(ListResourcesRequestSchema, async () => {
    await ensureAuth();
    try {
        const resources = [];

        // 1. Collections listing (if admin)
        try {
            const collections = await pb.collections.getFullList();
            resources.push({
                uri: "pocketbase://collections",
                name: "Collections List",
                mimeType: "application/json",
                description: "List of all collections in the PocketBase instance",
            });

            // 2. Add resource for each collection's records
            for (const col of collections) {
                resources.push({
                    uri: `pocketbase://${col.name}/records`,
                    name: `Records in ${col.name}`,
                    mimeType: "application/json",
                    description: `List of records in the ${col.name} collection`,
                });
                resources.push({
                    uri: `pocketbase://${col.name}/schema`,
                    name: `Schema of ${col.name}`,
                    mimeType: "application/json",
                    description: `Schema definition for ${col.name}`,
                });
            }
        } catch (e) {
            // Non-admin might fail to list collections
            console.error("Failed to list collections for resources:", e);
        }

        return {
            resources,
        };
    } catch (error: any) {
        throw new McpError(ErrorCode.InternalError, `Failed to list resources: ${error.message}`);
    }
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    await ensureAuth();
    const url = new URL(request.params.uri);
    const pathParts = url.pathname.split("/").filter(Boolean); // e.g. ["collections"] or ["users", "records"]
    const hostname = url.hostname; // e.g. "collections" (if uri is pocketbase://collections) ?? No, uri schema is weird here if not properly formatted.
    // Using standard URI parsing: pocketbase://collections -> host="collections"
    // pocketbase://users/records -> host="users", path="/records"

    // Actually, let's parse based on string patterns for simplicity and robustness
    const uri = request.params.uri;

    if (uri === "pocketbase://collections") {
        try {
            const collections = await pb.collections.getFullList();
            return {
                contents: [
                    {
                        uri: request.params.uri,
                        mimeType: "application/json",
                        text: JSON.stringify(collections, null, 2),
                    },
                ],
            };
        } catch (e: any) {
            throw new McpError(ErrorCode.InternalError, `Failed to fetch collections: ${e.message}`);
        }
    }

    const recordMatch = uri.match(/^pocketbase:\/\/([^/]+)\/records$/);
    if (recordMatch && recordMatch[1]) {
        const collectionName = recordMatch[1];
        try {
            // Reading a resource typically implies getting a dump or a list. 
            // We'll fetch the first 100 records as a preview resource.
            const records = await pb.collection(collectionName).getList(1, 100);
            return {
                contents: [
                    {
                        uri: request.params.uri,
                        mimeType: "application/json",
                        text: JSON.stringify(records, null, 2),
                    },
                ],
            };
        } catch (e: any) {
            throw new McpError(ErrorCode.InternalError, `Failed to fetch records for ${collectionName}: ${e.message}`);
        }
    }

    const schemaMatch = uri.match(/^pocketbase:\/\/([^/]+)\/schema$/);
    if (schemaMatch && schemaMatch[1]) {
        const collectionName = schemaMatch[1];
        try {
            // If we are admin, we can get the collection details which includes schema
            const collection = await pb.collections.getOne(collectionName);
            return {
                contents: [{
                    uri: request.params.uri,
                    mimeType: "application/json",
                    text: JSON.stringify(collection, null, 2)
                }]
            };
        } catch (e: any) {
            // Fallback if not admin: we might not be able to get full schema, 
            // but maybe we can infer or it just fails.
            throw new McpError(ErrorCode.InternalError, `Failed to fetch schema for ${collectionName}: ${e.message}`);
        }
    }

    throw new McpError(ErrorCode.InvalidRequest, `Unknown resource: ${request.params.uri}`);
});

/**
 * Tools
 */
server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
        tools: [
            {
                name: "list_collections",
                description: "List and search collections",
                inputSchema: {
                    type: "object",
                    properties: {
                        page: { type: "number", description: "Page number (default 1)" },
                        perPage: { type: "number", description: "Collections per page (default 30)" },
                        filter: { type: "string", description: "Filter expression" },
                        sort: { type: "string", description: "Sort expression" },
                    },
                },
            },
            {
                name: "create_collection",
                description: `Create a new collection. 
Rules (listRule, etc.) are applied in a second step to allow self-referencing fields.
Field definitions should be flattened (e.g. { "name": "title", "type": "text", "required": true }).
To set a rule to admin-only, use null (or omit). To set to public, use "".`,
                inputSchema: {
                    type: "object",
                    properties: {
                        name: { type: "string", description: "Name of the collection" },
                        type: { type: "string", description: "Type of collection (base, auth, view)" },
                        fields: {
                            type: "array",
                            description: "Array of field definitions. Example: [{ \"name\": \"title\", \"type\": \"text\" }]"
                        },
                        indexes: {
                            type: "array",
                            description: "Array of index definitions"
                        },
                        system: { type: "boolean", description: "Is system collection" },
                        listRule: { type: ["string", "null"], description: "API Rule for listing (null = admin only, \"\" = public)" },
                        viewRule: { type: ["string", "null"], description: "API Rule for viewing" },
                        createRule: { type: ["string", "null"], description: "API Rule for creating" },
                        updateRule: { type: ["string", "null"], description: "API Rule for updating" },
                        deleteRule: { type: ["string", "null"], description: "API Rule for deleting" },
                        options: { type: "object", description: "Collection options (e.g. for views or auth)" }
                    },
                    required: ["name", "type"],
                },
            },
            {
                name: "update_collection",
                description: "Update an existing collection",
                inputSchema: {
                    type: "object",
                    properties: {
                        idOrName: { type: "string", description: "The ID or name of the collection to update" },
                        data: {
                            type: "object",
                            description: "The collection data to update (fields, rules, etc)"
                        }
                    },
                    required: ["idOrName", "data"],
                },
            },
            {
                name: "delete_collection",
                description: "Delete a collection",
                inputSchema: {
                    type: "object",
                    properties: {
                        idOrName: { type: "string", description: "The ID or name of the collection to delete" },
                    },
                    required: ["idOrName"],
                },
            },
            {
                name: "import_collections",
                description: "Import collections (bulk create/update). Changes the schema.",
                inputSchema: {
                    type: "object",
                    properties: {
                        collections: {
                            type: "array",
                            description: "List of collection objects to import"
                        },
                        deleteMissing: {
                            type: "boolean",
                            description: "If true, collections not in the list will be deleted"
                        }
                    },
                    required: ["collections"],
                },
            },
            {
                name: "list_records",
                description: "List and search records in a collection",
                inputSchema: {
                    type: "object",
                    properties: {
                        collection: { type: "string", description: "Name or ID of the collection" },
                        page: { type: "number", description: "Page number (default 1)" },
                        perPage: { type: "number", description: "Records per page (default 30)" },
                        filter: { type: "string", description: "Filter expression (e.g. 'created > \"2022-01-01\"')" },
                        sort: { type: "string", description: "Sort expression (e.g. '-created')" },
                        expand: { type: "string", description: "Relations to expand" },
                    },
                    required: ["collection"],
                },
            },
            {
                name: "get_record",
                description: "Get a single record by ID",
                inputSchema: {
                    type: "object",
                    properties: {
                        collection: { type: "string", description: "Name or ID of the collection" },
                        id: { type: "string", description: "ID of the record" },
                        expand: { type: "string", description: "Relations to expand" },
                    },
                    required: ["collection", "id"],
                },
            },
            {
                name: "create_record",
                description: "Create a new record in a collection",
                inputSchema: {
                    type: "object",
                    properties: {
                        collection: { type: "string", description: "Name or ID of the collection" },
                        data: {
                            type: "object",
                            description: "The record data as a JSON object"
                        },
                        expand: { type: "string", description: "Relations to expand in the response" },
                    },
                    required: ["collection", "data"],
                },
            },
            {
                name: "update_record",
                description: "Update an existing record",
                inputSchema: {
                    type: "object",
                    properties: {
                        collection: { type: "string", description: "Name or ID of the collection" },
                        id: { type: "string", description: "ID of the record" },
                        data: {
                            type: "object",
                            description: "The data to update"
                        },
                        expand: { type: "string", description: "Relations to expand in the response" },
                    },
                    required: ["collection", "id", "data"],
                },
            },
            {
                name: "delete_record",
                description: "Delete a record",
                inputSchema: {
                    type: "object",
                    properties: {
                        collection: { type: "string", description: "Name or ID of the collection" },
                        id: { type: "string", description: "ID of the record" },
                    },
                    required: ["collection", "id"],
                },
            },
        ],
    };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    await ensureAuth();

    const { name, arguments: args } = request.params;

    if (!args) {
        throw new McpError(ErrorCode.InvalidParams, "Missing arguments");
    }

    try {
        switch (name) {
            case "list_collections": {
                const page = Number(args.page) || 1;
                const perPage = Number(args.perPage) || 30;
                const options: any = {};
                if (args.filter) options.filter = String(args.filter);
                if (args.sort) options.sort = String(args.sort);

                const result = await pb.collections.getList(page, perPage, options);
                return {
                    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
                };
            }

            case "create_collection": {
                // PocketBase expects "fields" not "schema"
                // Also we need to handle rules in a second step if they reference fields
                const {
                    listRule, viewRule, createRule, updateRule, deleteRule,
                    ...initialData
                } = args as any;

                // If user passed "schema" instead of "fields", map it
                if (initialData.schema && !initialData.fields) {
                    initialData.fields = initialData.schema;
                    delete initialData.schema;
                }

                // 1. Create collection with fields but NO rules (to avoid validation errors on self-ref)
                const collection = await pb.collections.create(initialData);

                // 2. Update with rules if provided
                const rulesToUpdate: any = {};
                if (listRule !== undefined) rulesToUpdate.listRule = listRule;
                if (viewRule !== undefined) rulesToUpdate.viewRule = viewRule;
                if (createRule !== undefined) rulesToUpdate.createRule = createRule;
                if (updateRule !== undefined) rulesToUpdate.updateRule = updateRule;
                if (deleteRule !== undefined) rulesToUpdate.deleteRule = deleteRule;

                if (Object.keys(rulesToUpdate).length > 0) {
                    const updatedCollection = await pb.collections.update(collection.id, rulesToUpdate);
                    return {
                        content: [{ type: "text", text: JSON.stringify(updatedCollection, null, 2) }],
                    };
                }

                return {
                    content: [{ type: "text", text: JSON.stringify(collection, null, 2) }],
                };
            }
                ;
        }

            case "update_collection": {
            const idOrName = String(args.idOrName);
            const data = args.data as any;
            const result = await pb.collections.update(idOrName, data);
            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            };
        }

            case "delete_collection": {
            const idOrName = String(args.idOrName);
            await pb.collections.delete(idOrName);
            return {
                content: [{ type: "text", text: `Collection ${idOrName} deleted successfully` }],
            };
        }

            case "import_collections": {
            const collections = args.collections as any[];
            const deleteMissing = Boolean(args.deleteMissing);

            // PocketBase SDK: import(collections, deleteMissing = false)
            await pb.collections.import(collections, deleteMissing);
            return {
                content: [{ type: "text", text: "Collections imported successfully" }],
            };
        }

            case "list_records": {
            const collection = String(args.collection);
            const page = Number(args.page) || 1;
            const perPage = Number(args.perPage) || 30;
            const options: any = {};
            if (args.filter) options.filter = String(args.filter);
            if (args.sort) options.sort = String(args.sort);
            if (args.expand) options.expand = String(args.expand);

            const result = await pb.collection(collection).getList(page, perPage, options);
            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            };
        }

            case "get_record": {
            const collection = String(args.collection);
            const id = String(args.id);
            const options: any = {};
            if (args.expand) options.expand = String(args.expand);

            const result = await pb.collection(collection).getOne(id, options);
            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            };
        }

            case "create_record": {
            const collection = String(args.collection);
            const data = args.data as any;
            const options: any = {};
            if (args.expand) options.expand = String(args.expand);

            const result = await pb.collection(collection).create(data, options);
            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            };
        }

            case "update_record": {
            const collection = String(args.collection);
            const id = String(args.id);
            const data = args.data as any;
            const options: any = {};
            if (args.expand) options.expand = String(args.expand);

            const result = await pb.collection(collection).update(id, data, options);
            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            };
        }

            case "delete_record": {
            const collection = String(args.collection);
            const id = String(args.id);

            await pb.collection(collection).delete(id);
            return {
                content: [{ type: "text", text: `Record ${id} deleted successfully` }],
            };
        }

            default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }
    } catch (error: any) {
    const errorMessage = error?.response?.message || error.message || "Unknown error";
    // PocketBase errors often have data object with details
    const details = error?.response?.data ? JSON.stringify(error.response.data) : "";
    return {
        content: [
            {
                type: "text",
                text: `Error performing ${name}: ${errorMessage} ${details}`
            }
        ],
        isError: true,
    };
}
});

const transport = new StdioServerTransport();
await server.connect(transport);
