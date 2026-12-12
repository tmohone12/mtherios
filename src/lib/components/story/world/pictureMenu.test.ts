import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import { story } from '$lib/stores/story.svelte';
import type { Character } from '$lib/types';
import { PICTURE_MAX_BYTES, editablePictureUrl, pictureFileError, pictureSettingsTarget, readPictureFile } from './pictureMenu';
import PictureMenu from './PictureMenu.svelte';
import PortraitMenu from './PortraitMenu.svelte';

describe('shared picture checks', () => {
	it('keeps the 3,000,000-byte limit and the image-only rule for portraits', () => {
		expect(PICTURE_MAX_BYTES).toBe(3_000_000);
		expect(pictureFileError({ type: 'image/png', size: 3_000_000 }, 'portrait')).toBe('');
		expect(pictureFileError({ type: 'image/gif', size: 10 }, 'portrait')).toBe('');
		expect(pictureFileError({ type: 'image/png', size: 3_000_001 }, 'portrait')).toBe('Portrait files must be 3 MB or smaller.');
		expect(pictureFileError({ type: 'application/pdf', size: 10 }, 'portrait')).toBe('Choose an image file.');
	});
	it('names the picture and holds a place to the types the server stores', () => {
		const accept = ['image/png', 'image/jpeg', 'image/webp'];
		expect(pictureFileError({ type: 'image/webp', size: 3_000_000 }, 'picture', accept)).toBe('');
		expect(pictureFileError({ type: 'image/webp', size: 3_000_001 }, 'picture', accept)).toBe('Picture files must be 3 MB or smaller.');
		expect(pictureFileError({ type: 'image/gif', size: 10 }, 'picture', accept)).toBe('Choose a PNG, JPEG or WebP image.');
		expect(pictureFileError({ type: '', size: 10 }, 'picture', accept)).toBe('Choose a PNG, JPEG or WebP image.');
	});
	it('reads a chosen file as a data URL and reports a failed read', async () => {
		const reader = { result: 'data:image/png;base64,AAAA', onload: null as null | (() => void), onerror: null as null | (() => void), readAsDataURL() { this.onload?.(); } };
		expect(await readPictureFile({} as Blob, reader, 'Could not read that picture.')).toBe('data:image/png;base64,AAAA');
		const broken = { result: null, onload: null as null | (() => void), onerror: null as null | (() => void), readAsDataURL() { this.onerror?.(); } };
		await expect(readPictureFile({} as Blob, broken, 'Could not read that picture.')).rejects.toThrow('Could not read that picture.');
	});
	it('offers only a real address for editing, never stored bytes or a game asset path', () => {
		expect(editablePictureUrl('https://example.test/a.png')).toBe('https://example.test/a.png');
		expect(editablePictureUrl('data:image/png;base64,AAAA')).toBe('');
		expect(editablePictureUrl(null)).toBe('');
		expect(editablePictureUrl('/api/assets/1?projectId=p', true)).toBe('');
		expect(editablePictureUrl('/api/assets/1?projectId=p')).toBe('/api/assets/1?projectId=p');
	});
	it('points an image failure at the setting that fixes it', () => {
		expect(pictureSettingsTarget('Image generation is disabled for this game.')).toBe('agents');
		expect(pictureSettingsTarget('Configure an enabled image generation service and key before requesting an image.')).toBe('image-model');
		expect(pictureSettingsTarget('Image provider returned HTTP 402.')).toBe('image-model');
		expect(pictureSettingsTarget('Picture files must be 3 MB or smaller.')).toBe(null);
		expect(pictureSettingsTarget('')).toBe(null);
	});
});

describe('picture menu first paint', () => {
	const base = { urlOpen: false, urlDraft: '', saving: false, generating: false, disabled: false,
		onfile: () => {}, ongenerate: () => {}, onopenurl: () => {}, onsaveurl: () => {}, onclear: () => {}, onsettings: () => {} };
	it('renders the place wording, the file types it accepts and an open address editor', () => {
		const { body } = render(PictureMenu, { props: { ...base, name: 'Storm Harbor', noun: 'picture', changeLabel: 'Change the picture of Storm Harbor', hasPicture: true,
			urlOpen: true, urlDraft: 'https://example.test/a.png', accept: 'image/png,image/jpeg,image/webp', message: 'Picture ready.', error: 'Image generation is disabled for this game.' } });
		expect(body).toContain('aria-label="Change the picture of Storm Harbor"');
		expect(body).toMatch(/>\s*Picture\s*</);
		expect(body).toContain('accept="image/png,image/jpeg,image/webp"');
		expect(body).toContain('aria-label="Storm Harbor picture URL"');
		expect(body).toContain('Picture ready.');
		expect(body).toContain('role="alert"');
		expect(body).toContain('Enable images');
	});
	it('keeps the character portrait menu as it was', () => {
		story.currentStory = null;
		const character = { id: 'npc', name: 'Mira', portrait: null } as unknown as Character;
		const { body } = render(PortraitMenu, { props: { character } });
		expect(body).toContain('aria-label="Change Mira\'s portrait"');
		expect(body).toMatch(/>\s*Portrait\s*</);
		expect(body).toContain('aria-haspopup="menu"');
		expect(body).toContain('accept="image/*"');
		expect(body).toContain('class="sr-only"');
		expect(body).not.toContain('role="alert"');
		expect(body).not.toContain('url-editor');
	});
});
