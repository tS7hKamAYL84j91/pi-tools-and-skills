import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Standalone test process only. No discovered providers, agent files, tools or network.
export async function createFixturePi() {
	assert.equal(process.env.HOME, '/nonexistent');
	assert.equal(process.env.PI_OFFLINE, '1');
	assert(Object.keys(process.env).every(k => ['HOME', 'PATH', 'PI_OFFLINE', 'NODE_TEST_CONTEXT'].includes(k)));
	globalThis.fetch = async () => { throw Error('offline'); };
	const root = existsSync('/lab/pi-sdk') ? '/lab/pi-sdk' : join(dirname(process.execPath), '../lib/node_modules/@earendil-works/pi-coding-agent');
	// CI uses the lockfile SDK. The networkless lab mounts only the fixture and its SDK.
	const checkout = existsSync(new URL('../node_modules/@earendil-works/pi-coding-agent/dist/index.js', import.meta.url));
	const sdk = checkout ? await import('@earendil-works/pi-coding-agent') : await import(pathToFileURL(join(root, 'dist/index.js')).href);
	const ai = checkout ? await import('@earendil-works/pi-ai') : await import(pathToFileURL(join(root, 'node_modules/@earendil-works/pi-ai/dist/index.js')).href);
	const faux = ai.fauxProvider({ provider: 'labfixture', api: 'labfixture', models: [{ id: 'offline' }], tokensPerSecond: 10000 });
	const runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
	runtime.registerNativeProvider(faux.provider);
	const workspace = '/nonexistent';
	const sessionManager = sdk.SessionManager.inMemory(workspace);
	const extensionRuntime = sdk.createExtensionRuntime();
	const { session } = await sdk.createAgentSession({
		cwd: workspace, agentDir: workspace, modelRuntime: runtime, sessionManager, model: faux.getModel(),
		tools: [], noTools: 'all', thinkingLevel: 'off',
		settingsManager: sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' }),
		resourceLoader: {
			getExtensions: () => ({ extensions: [], errors: [], runtime: extensionRuntime }), getSkills: () => ({ skills: [], diagnostics: [] }),
			getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }),
			getAgentsFiles: () => ({ agentsFiles: [] }), getSystemPrompt: () => 'Synthetic lab only', getSystemPromptSource: () => undefined,
			getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {},
		},
	});
	assert(!sessionManager.getSessionFile() && !session.getAllTools().length);
	let count = 0, pending;
	async function prompt(text, response) {
		faux.setResponses([ai.fauxAssistantMessage(response)]);
		await session.prompt(text, { expandPromptTemplates: false, source: 'extension' });
		assert.equal(session.getLastAssistantText(), response);
		return response;
	}
	return {
		get executions() { return count; },
		consult(question) { assert.equal(question, 'count?'); return prompt(question, `count: ${count}`); },
		async act(request, interpretation, signal, update) {
			update('running');
			if (request !== 'increment once' || interpretation !== 'increment') return 'clarify';
			await prompt(JSON.stringify({ request, interpretation }), 'requires approval');
			if (signal.aborted) return 'cancelled';
			pending = Promise.withResolvers();
			const cancel = () => pending.resolve(false);
			signal.addEventListener('abort', cancel, { once: true });
			update('needs-decision');
			const approved = await pending.promise;
			signal.removeEventListener('abort', cancel);
			pending = undefined;
			if (signal.aborted) return 'cancelled';
			if (approved !== true) return 'denied';
			// Fixture-owned permission gate and effect, not a model assertion of success.
			count++;
			return `count: ${count}`;
		},
		decide(approved) { pending.resolve(approved); },
		close() { pending?.resolve(false); session.dispose(); },
	};
}
