import type { DreaminaIllustration } from '$lib/contracts/dreamina';
import { draftPrompt, getDirection, type ArtTarget, type Direction } from '$lib/services/imageDirection';

// Only interrupted editors survive navigation, never an explicit close or page reload.
const interrupted = new Map<string, { source?: string; prompt: string; preview?: string }>();

export class ArtDraft {
	prompt = $state('');
	preview = $state<string>();
	profile = $state.raw<Direction['profiles'][number]>();
	loading = $state(false);
	pending = $state(false);
	private ignored = $state(false);
	busy = $derived(this.pending && !this.ignored);
	error = $state('');
	private edited = false;
	private closed = false;
	private key: string;
	private source?: string;
	private revision = 0;

	constructor(private storyId: string, private target: ArtTarget) {
		this.key = JSON.stringify([storyId, target]);
	}

	// A review stays authoritative. Only entering the editor consumes matching edits.
	history(saved: DreaminaIllustration) {
		this.revision++;
		this.loading = false;
		this.source = JSON.stringify([saved.id, saved.state, saved.review, saved.prompt]);
		if (interrupted.get(this.key)?.source !== this.source) interrupted.delete(this.key);
		if (saved.prompt !== undefined) this.prompt = saved.prompt;
		this.edited = false;
		this.preview = undefined;
		// Failed requests reopen directly in the editor, usually without prompt text.
		if (saved.state === 'failed') return this.prefill();
	}

	edit(value: string) {
		this.edited = true;
		this.prompt = value;
	}

	async prefill() {
		const restored = interrupted.get(this.key);
		interrupted.delete(this.key);
		if (restored && restored.source === this.source) {
			this.edit(restored.prompt);
			this.preview = restored.preview;
		}
		if (this.edited || this.prompt || this.loading || this.closed) return;
		const revision = this.revision;
		const current = () => revision === this.revision && !this.edited && !this.closed;
		this.loading = true;
		try {
			const local = await draftPrompt(this.storyId, this.target);
			if (current()) this.prompt = local;
		} catch {
			if (current()) this.error = 'Local draft unavailable. Write your own image prompt below.';
		} finally {
			if (revision === this.revision) this.loading = false;
		}
	}

	close(remember = false) {
		if (this.closed) return;
		if (!remember) interrupted.delete(this.key);
		else if (this.edited || this.preview !== undefined) {
			if (interrupted.size >= 10) interrupted.delete(interrupted.keys().next().value!);
			interrupted.set(this.key, { source: this.source, prompt: this.prompt, preview: this.preview });
		}
		this.closed = true;
	}

	async loadProfile() {
		try {
			const { settings, profiles } = await getDirection(this.storyId);
			this.profile = profiles.find(p => p.id === settings.profileId);
		} catch {
			this.profile = undefined;
			this.error = 'Could not load the saved text model. Reopen to retry or edit manually.';
		}
	}

	ignoreReply() {
		this.ignored = true;
		this.error = 'Ignoring this reply. The text provider may still charge for it.';
	}

	async generate() {
		if (!this.profile || this.pending || this.closed) return;
		const model = this.profile;
		const previous = this.preview ?? this.prompt;
		this.ignored = false;
		this.pending = true;
		this.error = '';
		try {
			// Another device may have changed the campaign since this sheet opened.
			await this.loadProfile();
			if (this.closed || this.ignored || !this.profile) return;
			if (model.id !== this.profile.id || model.label !== this.profile.label || model.binding !== this.profile.binding) {
				this.error = 'Text model or connection changed. Check Settings → Models before drafting.';
				return;
			}
			const preview = await draftPrompt(this.storyId, this.target, { expectedProfile: model.binding, previous });
			if (!this.closed && !this.ignored) this.preview = preview;
		} catch {
			if (!this.ignored) this.error = 'AI draft unavailable. Your edits are intact. Check the text model before retrying; a call may have been billed.';
		} finally {
			this.pending = false;
		}
	}

	accept() {
		if (this.preview !== undefined && !this.busy) {
			this.edit(this.preview);
			this.preview = undefined;
			this.error = '';
		}
	}
}
