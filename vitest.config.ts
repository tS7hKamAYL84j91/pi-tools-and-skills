import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		maxConcurrency: 20,
		include: ["tests/**/*.test.ts", "extensions/**/*.test.ts"],
		coverage: {
			provider: "v8",
			include: ["extensions/**/*.ts"],
		},
	},
});
