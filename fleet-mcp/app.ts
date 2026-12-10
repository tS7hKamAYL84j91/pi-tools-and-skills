import type { Server as HttpServer } from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetConfig } from "./config.js";
import { FleetGateway } from "./gateway.js";
import { createMcpServer, startHttp } from "./server.js";

interface FleetRuntime {
	close(): Promise<void>;
}

function closeHttp(server: HttpServer): Promise<void> {
	return new Promise((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()));
	});
}

/** Start the selected transports and return an explicit graceful-shutdown boundary. */
export async function startFleet(config: FleetConfig): Promise<FleetRuntime> {
	const gateway = new FleetGateway(config);
	await gateway.init();
	let stdioServer: McpServer | undefined;
	let httpServer: HttpServer | undefined;

	if (config.transport === "stdio" || config.transport === "both") {
		stdioServer = createMcpServer(config, gateway);
		await stdioServer.connect(new StdioServerTransport());
	}
	if (config.transport === "http" || config.transport === "both") {
		httpServer = await startHttp(config, gateway);
	}

	return {
		async close() {
			if (httpServer) await closeHttp(httpServer);
			await stdioServer?.close();
		},
	};
}
