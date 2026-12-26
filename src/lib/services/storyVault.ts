export async function downloadStoryVaultArchive(storyId: string): Promise<void> {
	const params = new URLSearchParams({ storyId });
	const response = await fetch(`/api/wiki/story-vault/archive?${params.toString()}`);
	if (!response.ok) {
		const body = await response.json().catch(() => ({}));
		throw new Error(typeof (body as { error?: unknown }).error === 'string'
			? (body as { error: string }).error
			: `Story vault archive failed: ${response.status}`);
	}
	const blob = await response.blob();
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = archiveFilename(response.headers.get('Content-Disposition')) || `${storyId}.wiki.zip`;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	URL.revokeObjectURL(url);
}

function archiveFilename(contentDisposition: string | null): string | null {
	if (!contentDisposition) return null;
	const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(contentDisposition);
	if (!match?.[1]) return null;
	try {
		return decodeURIComponent(match[1]);
	} catch {
		return match[1];
	}
}
