import { describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import ts from 'typescript';
import { LOCATION_PICTURE_MEDIA_TYPES } from '$lib/contracts/locationLore';
import { editablePictureUrl, pictureFileError, readPictureFile } from '$lib/components/story/world/pictureMenu';
import LocationPicture from './LocationPicture.svelte';

const ASSET = '/api/assets/11111111-2222-4333-8444-555555555555?projectId=shelf&gameId=story';
const props = { name: 'Storm Harbor', pictureUrl: null as string | null, onsave: async () => {}, ongenerate: async () => ({ applied: true }) };

// Server render of the first paint (no effects run).
describe('location picture section', () => {
	it('reserves the landscape frame and offers the picture menu when the place has no picture', () => {
		const { body } = render(LocationPicture, { props });
		expect(body).toMatch(/<h3[^>]*>Picture<\/h3>/);
		expect(body).toMatch(/class="picture-frame[^"]*"/);
		expect(body).toContain('No picture yet');
		expect(body).not.toContain('<img');
		expect(body).toContain('aria-label="Change the picture of Storm Harbor"');
		expect(body).toContain('aria-haspopup="menu"');
		expect(body).toContain('accept="image/png,image/jpeg,image/webp"');
	});
	it('shows the picture inside the same frame as a button that opens the full-size view', () => {
		const { body } = render(LocationPicture, { props: { ...props, pictureUrl: ASSET } });
		expect(body).toMatch(/class="picture-frame[^"]*"/);
		expect(body).toMatch(/<button[^>]*aria-label="View the picture of Storm Harbor at full size"/);
		expect(body).toContain(`src="${ASSET.replaceAll('&', '&amp;')}"`);
		expect(body).toMatch(/<img[^>]*width="1600"[^>]*height="900"/);
		expect(body).not.toContain('No picture yet');
		// The viewer and the clear confirmation render nothing until they are opened.
		expect(body).not.toContain('role="alertdialog"');
		expect(body).not.toContain('role="dialog"');
	});
	it('keeps the frame at a fixed landscape ratio so the page does not jump when the image arrives', () => {
		const source = readFileSync('src/lib/components/database/LocationPicture.svelte', 'utf8');
		expect(source).toMatch(/\.picture-frame \{[^}]*aspect-ratio: 16 \/ 9/);
		expect(source).toContain('<ConfirmDialog');
		expect(source).toContain('<PortraitViewer');
		expect(source).toContain('<PictureMenu');
	});
});

// Run the actual event handlers with deferred I/O, as workspaceQol.test.ts does.
function handlers(file: string, names: string[], state: Record<string, unknown>) {
	const script = readFileSync(`src/lib/components/${file}.svelte`, 'utf8').match(/<script lang="ts">([\s\S]*?)<\/script>/)![1];
	const ast = ts.createSourceFile('component.ts', script, ts.ScriptTarget.Latest, true);
	const functions = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ''));
	expect(functions).toHaveLength(names.length);
	const context = createContext({ Error, console: { error: vi.fn(), warn: vi.fn() }, ...state });
	runInContext(ts.transpileModule(functions.map(node => node.getText(ast)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
	return context;
}

describe('location picture actions', () => {
	const shared = { pictureFileError, readPictureFile, editablePictureUrl, LOCATION_PICTURE_MEDIA_TYPES };
	const state = () => ({ ...shared, mounted: true, disabled: false, saving: false, generating: false, pictureError: '', message: '', urlOpen: false, urlDraft: '', confirmingClear: false, onbusy: vi.fn() });

	it.each([3_000_000, 3_000_001])('handles a %i-byte upload at the 3 MB boundary', async size => {
		const savePicture = vi.fn(async () => true);
		class FileReader { result = 'data:image/png;base64,picture'; onload = () => {}; readAsDataURL() { this.onload(); } }
		const page = handlers('database/LocationPicture', ['loadPictureFile'], { ...state(), FileReader, savePicture });
		const input = { files: [{ type: 'image/png', size }], value: 'harbor.png' };
		await page.loadPictureFile({ currentTarget: input });
		expect(input.value).toBe('');
		if (size === 3_000_000) expect(savePicture).toHaveBeenCalledExactlyOnceWith('data:image/png;base64,picture');
		else {
			expect(savePicture).not.toHaveBeenCalled();
			expect(page.pictureError).toBe('Picture files must be 3 MB or smaller.');
		}
	});
	it('rejects a file type the server does not store', async () => {
		const savePicture = vi.fn(async () => true);
		const page = handlers('database/LocationPicture', ['loadPictureFile'], { ...state(), savePicture });
		await page.loadPictureFile({ currentTarget: { files: [{ type: 'image/gif', size: 10 }], value: 'a.gif' } });
		expect(savePicture).not.toHaveBeenCalled();
		expect(page.pictureError).toBe('Choose a PNG, JPEG or WebP image.');
	});
	it('sends the picture alone and shows a save failure beside the menu', async () => {
		const onsave = vi.fn(async () => undefined);
		const page = handlers('database/LocationPicture', ['savePicture', 'setBusy'], { ...state(), onsave });
		expect(await page.savePicture(null)).toBe(true);
		expect(onsave).toHaveBeenCalledExactlyOnceWith(null);
		expect(page.onbusy.mock.calls).toEqual([[true], [false]]);
		page.onsave = vi.fn(async () => { throw new Error('The story changed since this location was opened. Reload the location before saving.'); });
		expect(await page.savePicture('https://example.test/a.png')).toBe(false);
		expect(page.pictureError).toContain('story changed');
		expect(page.saving).toBe(false);
	});
	it('does nothing while another edit holds the workspace', async () => {
		const onsave = vi.fn(async () => undefined), ongenerate = vi.fn(async () => ({ applied: true }));
		const page = handlers('database/LocationPicture', ['savePicture', 'generatePicture', 'setBusy'], { ...state(), disabled: true, onsave, ongenerate });
		expect(await page.savePicture('https://example.test/a.png')).toBe(false);
		await page.generatePicture();
		expect(onsave).not.toHaveBeenCalled();
		expect(ongenerate).not.toHaveBeenCalled();
	});
	it('generates only when asked, once, and reports what happened', async () => {
		const ongenerate = vi.fn(async () => ({ applied: true }));
		const page = handlers('database/LocationPicture', ['generatePicture', 'setBusy'], { ...state(), ongenerate });
		expect(ongenerate).not.toHaveBeenCalled();
		await page.generatePicture();
		expect(ongenerate).toHaveBeenCalledOnce();
		expect(page.message).toBe('Picture ready.');
		expect(page.generating).toBe(false);
		page.ongenerate = vi.fn(async () => ({ applied: false, reason: 'location_changed' }));
		await page.generatePicture();
		expect(page.message).toContain('changed while the picture was generating');
		page.ongenerate = vi.fn(async () => { throw new Error('Image generation is disabled for this game.'); });
		await page.generatePicture();
		expect(page.pictureError).toBe('Image generation is disabled for this game.');
		expect(page.message).toBe('');
	});
	it('asks before clearing and clears only on confirmation', async () => {
		const savePicture = vi.fn(async () => true);
		const page = handlers('database/LocationPicture', ['requestClear', 'clearPicture'], { ...state(), savePicture });
		page.requestClear();
		expect(page.confirmingClear).toBe(true);
		expect(savePicture).not.toHaveBeenCalled();
		await page.clearPicture();
		expect(savePicture).toHaveBeenCalledExactlyOnceWith(null);
		expect(page.confirmingClear).toBe(false);
	});
});

describe('location workspace picture wiring', () => {
	const workspace = readFileSync('src/lib/components/database/LocationWorkspace.svelte', 'utf8');
	it('puts the Picture section first in the workspace', () => {
		const markup = workspace.slice(workspace.indexOf('</script>'));
		expect(markup.indexOf('<LocationPicture')).toBeGreaterThan(-1);
		expect(markup.indexOf('<LocationPicture')).toBeLessThan(markup.indexOf('class="breadcrumbs"'));
	});
	it('saves through the revision-checked location save and reloads', async () => {
		const runCommand = vi.fn(async () => ({}));
		const reload = vi.fn(async () => undefined);
		const page = handlers('database/LocationWorkspace', ['savePicture'], { runCommand, reload, locationId: 'harbor', data: { storyVersion: 14 } });
		await page.savePicture(null);
		expect(runCommand).toHaveBeenCalledExactlyOnceWith('world.location.save', expect.objectContaining({ locationId: 'harbor', expectedVersion: 14, picture: null }));
		expect(reload).toHaveBeenCalledOnce();
		runCommand.mockRejectedValueOnce(new Error('The story changed since this location was opened.'));
		await expect(page.savePicture('https://example.test/a.png')).rejects.toThrow('story changed');
	});
	it('asks the server for one generated picture and never sends a prompt from the browser', async () => {
		const runCommand = vi.fn(async () => ({ status: 'complete', imageResult: { applied: true } }));
		const reload = vi.fn(async () => undefined);
		const page = handlers('database/LocationWorkspace', ['generatePicture'], { runCommand, reload, uuid: () => 'call_1', locationId: 'harbor', gameId: 'story', data: { projectId: 'shelf' } });
		expect(await page.generatePicture()).toEqual({ applied: true });
		expect(runCommand).toHaveBeenCalledExactlyOnceWith('image.location.request', { projectId: 'shelf', gameId: 'story', locationId: 'harbor', callId: 'call_1' });
		expect(reload).toHaveBeenCalledOnce();
		page.data = {};
		await expect(page.generatePicture()).rejects.toThrow('Save this story to the server');
	});
});
