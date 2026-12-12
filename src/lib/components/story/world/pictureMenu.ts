/**
 * The checks every picture menu shares: a character portrait (PortraitMenu) and a location picture
 * (LocationWorkspace). The menu itself is PictureMenu.svelte; each owner keeps its own save and generate calls.
 */

/** Upload limit for a portrait or a location picture. */
export const PICTURE_MAX_BYTES = 3_000_000;
export type PictureNoun = 'portrait' | 'picture';

/**
 * Why a chosen file cannot be used, or '' when it can. Without `accept`, any image type passes (portraits are
 * saved as chosen); with it, only the listed types pass (the server stores location pictures as files).
 */
export function pictureFileError(file: { type: string; size: number }, noun: PictureNoun, accept?: readonly string[]): string {
	if (accept ? !accept.includes(file.type) : !file.type.startsWith('image/')) return accept ? 'Choose a PNG, JPEG or WebP image.' : 'Choose an image file.';
	if (file.size > PICTURE_MAX_BYTES) return `${noun === 'portrait' ? 'Portrait' : 'Picture'} files must be 3 MB or smaller.`;
	return '';
}

type PictureReader = { result: unknown; onload: unknown; onerror: unknown; readAsDataURL(file: Blob): void };

/** The file as a data: URL. The caller supplies the FileReader, so the read can be tested without a browser. */
export function readPictureFile(file: Blob, reader: PictureReader, failure: string): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		reader.onload = () => resolve(String(reader.result ?? ''));
		reader.onerror = () => reject(new Error(failure));
		reader.readAsDataURL(file);
	});
}

/**
 * What the address field starts with. An uploaded portrait is a multi-megabyte data: URL, and a stored game
 * image (`addressesOnly`) has no address worth retyping; only a real link is offered for editing.
 */
export function editablePictureUrl(current: string | null | undefined, addressesOnly = false): string {
	const value = current ?? '';
	if (value.startsWith('data:')) return '';
	return addressesOnly && !/^https?:\/\//i.test(value) ? '' : value;
}

/** Which setting fixes an image failure: the game's image switch, the image model, or neither. */
export function pictureSettingsTarget(error: string): 'agents' | 'image-model' | null {
	if (!/disabled|configure|provider|model|credits|404|402/i.test(error)) return null;
	return /disabled/i.test(error) ? 'agents' : 'image-model';
}
