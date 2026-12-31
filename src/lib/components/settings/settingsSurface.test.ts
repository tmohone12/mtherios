import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';

// Source-text checks for the Settings and PWA surface (Quiet Ink stage 3F). Rendering is checked in the browser.
const read = (path: string) => readFileSync(`src/lib/components/${path}`, 'utf8');

const OWNED = [
	'settings/SettingsModal.svelte',
	'settings/AgentSettingsPanel.svelte',
	'settings/NarrativePresetsEditor.svelte',
	'settings/PromptsPanel.svelte',
	'settings/models/AdvancedModels.svelte',
	'settings/models/ConnectionForm.svelte',
	'settings/models/ConnectionsStrip.svelte',
	'settings/models/ModelPicker.svelte',
	'settings/models/ModelsPanel.svelte',
	'settings/models/RoleDrawer.svelte',
	'settings/models/RoleRow.svelte',
	'story/ContextWindow.svelte',
	'pwa/PwaLifecycle.svelte',
];

describe('settings modal', () => {
	const modal = read('settings/SettingsModal.svelte');

	it('offers Software updates independently of the temporary notice', () => {
		expect(modal.includes("label: 'Software updates'")).toBe(true);
		expect(modal.includes('<SoftwareUpdates')).toBe(true);
		const panel = read('settings/SoftwareUpdates.svelte');
		for (const text of ['Installed version', 'Latest on GitHub', 'Last check', 'Check for updates', 'Reload journal', 'tmohone12/mtherios']) expect(panel).toContain(text);
	});

	it('keeps the shell contracts other surfaces rely on', () => {
		for (const name of ['requestClose', 'navigate', 'focusDialog', 'mayLeaveModels', 'selectTab']) {
			expect(modal).toMatch(new RegExp(`\\bfunction ${name}\\(`));
		}
		expect(modal).toContain('let focusRole = $state<ModelRoleId | undefined>()');
		expect(modal).toContain('let modelsDirty = $state(false)');
		expect(modal).toContain('data-settings-close');
		expect(modal).toContain('<ModelsPanel onNavigate={navigate}');
	});

	it('shows the Theme picker only behind THEME_CHOICES_READY', () => {
		expect(modal).toMatch(/const THEME_CHOICES_READY = (true|false);/);
		const gate = modal.indexOf('{#if THEME_CHOICES_READY}');
		expect(gate).toBeGreaterThan(-1);
		const gated = modal.slice(gate, modal.indexOf('{/if}', gate));
		expect(gated).toContain('label="Theme"');
		expect(gated).toContain('settings.setTheme(');
		expect(modal.split('label="Theme"')).toHaveLength(2);
	});

	it('saves the reader text size and uses Switches for the Interface toggles', () => {
		expect(modal).toContain('label="Reader text size"');
		expect(modal).toContain('settings.setFontSize(');
		expect(modal).toContain('<Switch class="setting-switch" label="Auto-scroll to new content"');
		expect(modal).not.toContain('Hide suggestions');
		expect(modal).not.toContain('type="checkbox"');
	});

	it('removes the removed browser helper surface from Settings', () => {
		expect(modal).not.toContain('PromptInspector');
		expect(modal).not.toContain("id: 'inspector'");
		expect(modal).not.toContain('Suggestion and story-setup');
		const prompts = read('settings/PromptsPanel.svelte');
		const order = prompts.slice(prompts.indexOf('const SERVICE_ORDER'), prompts.indexOf('];', prompts.indexOf('const SERVICE_ORDER')));
		expect(order).not.toContain("'suggestions'");
		expect(order).not.toContain("'storySetupAssist'");
		expect(order).not.toContain("'dialogue'");
		expect(order).not.toContain("'classifier'");
		expect(prompts).not.toContain("serviceId === 'dialogue'");
		expect(prompts).not.toContain('Style guidance + core dialogue rules');
		const advanced = read('settings/models/AdvancedModels.svelte');
		expect(advanced).not.toContain('Dialogue coverage');
		expect(advanced).not.toContain('dialogueMode');
		expect(advanced).not.toContain('setDialogueMode');
	});

	it('removes the retired adaptive GM research and batch authoring controls while keeping GM research controls', () => {
		const panel = read('settings/AgentSettingsPanel.svelte');
		expect(panel).not.toContain('gmAdaptiveResearch');
		expect(panel).not.toContain('Adaptive GM research');
		expect(panel).toContain("'gmResearch'");
		expect(panel).toContain("'gmInvestigation'");
		expect(panel).not.toContain('assistantSubagents');
		expect(panel).not.toContain('Batch helpers');
		expect(panel).not.toContain('batchAuthoring');
		const drawer = read('settings/models/RoleDrawer.svelte');
		for (const removed of ['BATCH_FIELDS', 'batchBudgetProblem', 'commitBatchBudget', 'Batch helpers',
			'Max batch spend', 'Input USD per million tokens', 'Output USD per million tokens', 'batchEnabled']) {
			expect(drawer, removed).not.toContain(removed);
		}
		expect(drawer).toContain('Agent run limits');
		const advanced = read('settings/models/AdvancedModels.svelte');
		expect(advanced).not.toContain('batchBudget');
		expect(advanced).not.toContain('batch spend ceiling');
		expect(read('settings/models/RoleRow.svelte')).not.toMatch(/authoring:\s*'[^']*batch/i);
	});

	it('removes local source folder settings while keeping agent preference saves and scoped tools', () => {
		const panel = read('settings/AgentSettingsPanel.svelte');
		expect(panel).not.toContain('SourceMountSettings');
		expect(panel).not.toContain('Local source folders');
		expect(panel).not.toContain('source.mounts');
		expect(panel).toContain("command('settings.agent.save'");
		expect(panel).toContain("command('settings.agent.get'");
		expect(panel).toContain('Save tool preferences');
		expect(existsSync('src/lib/components/settings/SourceMountSettings.svelte')).toBe(false);
	});

	it('keeps MemoryProcessingStatus in the Memory tab and drops the filler copy', () => {
		expect(modal).toContain('<MemoryProcessingStatus storyId={story.currentStory.serverStoryId} />');
		for (const filler of ['Your workspace', 'Make it your own', 'settings-eyebrow', 'settings-sidebar-note']) expect(modal).not.toContain(filler);
	});

	it('removes the retired economy mode preference and labels', () => {
		expect(modal).not.toContain('Economy mode');
		const contextWindow = read('story/ContextWindow.svelte');
		expect(contextWindow).not.toContain('Economy');
		expect(contextWindow).not.toContain('contracts/economy');
		const journal = read('story/JournalPanel.svelte');
		expect(journal).not.toContain('Economy');
		expect(journal).not.toContain('contracts/economy');
		const memory = read('memory/MemoryEvidence.svelte');
		expect(memory).not.toContain('Economy');
		expect(read('story/ActionInput.svelte')).not.toContain('economyMode');
	});
});

describe('context window', () => {
	const contextWindow = read('story/ContextWindow.svelte');

	it('links to the latest turn details instead of rendering ContextSelection', () => {
		expect(contextWindow).not.toContain('ContextSelection');
		expect(contextWindow).toContain('storyUi.requestTurnDetails()');
		expect(contextWindow).toContain('Open latest turn details');
	});

	it('keeps the budget meter on the shared Meter', () => {
		expect(contextWindow).toContain('<Meter ');
		expect(contextWindow).toContain('recordedDynamicContextBudget(backendReceipt)');
	});
});

describe('pwa lifecycle', () => {
	const pwa = read('pwa/PwaLifecycle.svelte');

	it('renders its prompts with Notice and Button and keeps the update path', () => {
		expect(pwa).toContain("import { Button, Notice } from '$lib/components/ui'");
		expect(pwa).toContain('onclick={() => void reloadUpdate()}');
		expect(pwa).toContain("waiting.postMessage({ type: 'SKIP_WAITING' })");
		// An installed app is resumed, not reloaded: it has to ask for the update itself, by both routes.
		expect(pwa).toContain('registration?.update()');
		expect(pwa).toContain("fetch('/api/app/version'");
		expect(pwa).toContain("document.addEventListener('visibilitychange'");
		expect(pwa).toContain("localStorage.setItem('nightChronicleInstallCoachDismissed', 'true')");
	});
});

describe('settings and PWA tokens', () => {
	it.each(OWNED)('%s uses tokens only', path => {
		const source = read(path);
		expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b(?![\w-])/); // raw hex colours
		expect(source).not.toMatch(/\b(?:rgba?|hsla?)\(/);
		expect(source).not.toMatch(/\b(?:amber|orange|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|red)-\d{2,3}\b/);
		expect(source).not.toMatch(/\b(?:bg|border|text)-(?:white|black)\//);
		expect(source).not.toMatch(/text-\[(?:8|9|10|11)px\]|font-size:\s*(?:8|9|10|11)(?:\.\d+)?px|font:\s*(?:\d+\s+)?(?:8|9|10|11)px/);
		expect(source).not.toMatch(/--color-(?:gold|crimson|surface)-|--border-color\b|--sage\b/);
		expect(source).not.toContain('role="group"');
	});
});
