import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["tests/tests.ts", "tests/tests-mock.ts", "tests/background-empty.ts"],
	},
});
