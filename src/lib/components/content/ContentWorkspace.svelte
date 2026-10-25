<script module lang="ts">
	import type { CanonicalKind } from '$lib/contracts/canonicalTypes';

	/** The ?source= deep links that open Documents with history at a revision. */
	export type ContentSource =
		| { kind: 'content'; id: string; revision: number }
		| { kind: 'content-type'; id: string; revision: number }
		| { kind: 'canonical'; recordKind: CanonicalKind; id: string; revision: number };

	export function parseContentSource(source: string | null | undefined): ContentSource | null {
		if (!source) return null;
		const content = /^content:([^@]+)@(\d+)/.exec(source);
		if (content) return { kind: 'content', id: content[1], revision: Number(content[2]) };
		const contentType = /^content-type:([^@]+)@(\d+)/.exec(source);
		if (contentType) return { kind: 'content-type', id: contentType[1], revision: Number(contentType[2]) };
		const canonical = /^canonical:(characters|locations|items|factions):([^@]+)@(\d+)/.exec(source);
		if (canonical) return { kind: 'canonical', recordKind: canonical[1] as CanonicalKind, id: canonical[2], revision: Number(canonical[3]) };
		return null;
	}
</script>

<script lang="ts">
	import { onMount, tick } from 'svelte';
	import {
		Archive, ArrowLeft, ArrowRightLeft, ChevronDown, ChevronRight, Copy, Download, Ellipsis, ExternalLink, Eye, FileText, Flag, Folder,
		FolderCog, FolderInput, FolderPlus, History, Library, List, MapPin, Package, Plus, RotateCcw, Shapes, Sparkles, Upload, Users, X,
	} from 'lucide-svelte';
	import { app } from '$lib/stores/app.svelte';
	import { postEngineCommand } from '$lib/services/backendMemory';
	import { gearExample, type ContentItem, type ContentType, type ContentDefinition } from '$lib/contracts/content';
	import {
		Button, ConfirmDialog, EmptyState, Field, IconButton, Menu, MenuItem, MenuLabel, MenuSeparator, Notice, PageHeader, Pill, ReviewPanel,
		SearchInput, Section, Segmented, Switch, media, type IconComponent, type Tone,
	} from '$lib/components/ui';
	import GameMigration from './GameMigration.svelte';
	import AssistantPanel from './AssistantPanel.svelte';
	import FolderManager from './FolderManager.svelte';
	import CanonicalTypeEditor from './CanonicalTypeEditor.svelte';
	import CanonicalContentEditor from './CanonicalContentEditor.svelte';
	import GmContextSelect, { gmContextIcon, gmContextLabel, type GmContextValue } from './GmContextSelect.svelte';
	import RevisionHistory, { type HistoryReview } from './RevisionHistory.svelte';

	let { onDirtyChange = (_dirty: boolean) => {} }: { onDirtyChange?: (dirty: boolean) => void } = $props();
	type Named = { id: string; name?: string; title?: string };
	let projects = $state<Named[]>([]), games = $state<Named[]>([]);
	let projectId = $state(''), gameId = $state('');
	let assistantOpen = $state(false);
	let types = $state<ContentType[]>([]), items = $state<ContentItem[]>([]);
	let selected = $state<ContentItem | null>(null), typeId = $state('');
	let title = $state(''), description = $state(''), folder = $state(''), slug = $state(''), dataText = $state('{}');
	let visibility = $state<'public' | 'gm'>('gm');
	let contextMode = $state<GmContextValue>(''), branchId = $state(''), povCharacter = $state('');
	let typeImpact = $state<{ total: number; inherited: number; pinned: number; partial: number; estimatedTokens: number } | null>(null);
	let typeDraft = $state(''), editingType = $state<ContentType | null>(null);
	let editor = $state<'none' | 'item' | 'type' | 'canonical' | 'canonical-type' | 'folders' | 'migration'>('none');
	let baseline = $state(''), busy = $state(false), message = $state(''), messageTone = $state<'info' | 'success' | 'warning' | 'danger'>('info'), query = $state('');
	let nextOffset = $state<number | null>(null), offset = $state(0);
	let includeDeleted = $state(false), restoreConfirmation = $state(false);
	let canonicalKind = $state<CanonicalKind>('characters'), canonicalTypeMode = $state('searchable'), canonicalRows = $state<Record<string, unknown>[]>([]);
	let canonicalBusy = $state(false), canonicalDirty = $state(false), canonicalId = $state(''), includeHidden = $state(false);
	let canonicalNext = $state<string | null>(null), canonicalOffset = $state(0);
	let preview = $state<ContentDefinition | null>(null), previewMessage = $state(''), previewCompatible = $state(true);
	type ImportReview = { ready: boolean; conflicts: { kind: string; message: string; sourceId: string; destinationId?: string }[]; typeCount: number; itemCount: number; reusedTypes: number; newTypes: number; projectId: string; gameId: string | null };
	let importReview = $state<ImportReview | null>(null), importBundle = $state<unknown>(null);
	type Revision = { revision: number; reason: string; snapshot: Record<string, unknown>; type_revision: number | null; created_at: string };
	type Review = { targetKind: 'item' | 'type'; id: string; targetRevision: number; currentRevision: number; expectedSnapshot: string; compatible: boolean; conflicts: string[]; changes: { field: string; from: unknown; to: unknown }[]; affectedDocuments: number };
	let historyRows = $state<Revision[]>([]), historyNext = $state<number | null>(null), restoreReview = $state<Review | null>(null), historyOpen = $state(false);
	let sourceRevision = $state<number | null>(null);
	let clearReview = $state<{ definition: ContentDefinition; expectedSnapshot: string; draft: string } | null>(null);
	/** Move or copy: the folder and slug fields above the document decide where it goes. */
	let organizeMode = $state<'move' | 'copy' | null>(null);
	let restoreDialogOpen = $state(false);
	let pendingDiscard = $state<(() => void) | null>(null);
	let importInput = $state<HTMLInputElement | null>(null), folderInput = $state<HTMLInputElement | null>(null);
	const itemSnapshot = () => JSON.stringify({ typeId, title, description, folder, slug, dataText, visibility, contextMode, branchId, povCharacter });
	const dirty = $derived(editor === 'item' ? itemSnapshot() !== baseline : editor === 'type' ? typeDraft !== baseline : (editor === 'canonical' || editor === 'canonical-type' || editor === 'folders' || editor === 'migration') ? canonicalDirty : false);
	const selectedType = $derived(types.find(type => type.id === typeId));
	let savedFolderPaths = $state<string[]>([]);
	const folders = $derived([...new Set([...savedFolderPaths, ...items.map(item => item.folder)])].sort());
	const writable = $derived(!selected || selected.game_id === (gameId || null));
	/** Only the folder or slug differs from the saved document, so a move or copy is safe. */
	const pathOnlyEdits = $derived(!!selected && title === selected.title && description === selected.description && dataText === JSON.stringify(selected.data, null, 2) && visibility === selected.visibility && contextMode === (selected.gm_context_mode ?? '') && branchId === (selected.branch_id ?? '') && povCharacter === (selected.pov_character ?? ''));
	const locked = $derived(busy || canonicalBusy || dirty);
	$effect(() => { onDirtyChange(dirty); });

	const builtInKinds: { kind: CanonicalKind; label: string; icon: IconComponent }[] = [
		{ kind: 'characters', label: 'Characters', icon: Users },
		{ kind: 'locations', label: 'Locations', icon: MapPin },
		{ kind: 'items', label: 'Items', icon: Package },
		{ kind: 'factions', label: 'Factions', icon: Flag },
	];
	const kindLabel = (kind: CanonicalKind) => builtInKinds.find(entry => entry.kind === kind)?.label ?? kind;
	const shelfName = $derived(projects.find(project => project.id === projectId)?.name ?? 'Shelf');
	const storyTitle = $derived(games.find(game => game.id === gameId)?.title ?? '');
	const scopeLabel = $derived(`${shelfName} › ${gameId ? storyTitle || 'Story' : 'Shared documents'}`);

	// The same engine commands and arguments as before; postEngineCommand replaces the local fetch wrapper.
	async function command(name: string, args: Record<string, unknown> = {}): Promise<any> {
		return await postEngineCommand('__app__', name, args);
	}
	const scope = () => ({ projectId, ...(gameId ? { gameId } : {}) });
	const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
	function notify(text: string, tone: typeof messageTone = 'info') { message = text; messageTone = tone; }
	async function act(action: () => Promise<void>) { busy = true; message = ''; messageTone = 'success'; try { await action(); } catch (error) { notify(errorText(error), 'danger'); } finally { busy = false; } }
	function leave() { if (dirty) { notify('Save or discard your edits first.', 'warning'); return false; } return !busy && !canonicalBusy; }
	function closeEditor() { sourceRevision = null; historyRows = []; historyNext = null; restoreReview = null; historyOpen = false; clearReview = null; canonicalId = ''; canonicalDirty = false; organizeMode = null; restoreDialogOpen = false; editor = 'none'; selected = null; preview = null; previewMessage = ''; baseline = ''; }
	/** Close, or ask first when the editor holds unsaved changes. */
	function confirmDiscard(action: () => void) { if (dirty) pendingDiscard = action; else action(); }
	function requestCloseEditor() { if (busy || canonicalBusy) return; confirmDiscard(closeEditor); }
	async function loadItems(append = false) {
		const folderList = await command('content.folders.list', scope()); savedFolderPaths = includeDeleted ? folderList.paths : folderList.activePaths;
		const result = await command('content.list', { ...scope(), q: query, offset, includeDeleted });
		items = append ? [...items, ...result.items] : result.items; nextOffset = result.nextOffset;
	}
	async function loadScope() {
		importReview = null; importBundle = null;
		closeEditor(); offset = 0;
		await act(async () => { types = (await command('content.types.list', scope())).types; await loadItems(); canonicalRows = []; });
	}
	async function selectProject() {
		importReview = null; importBundle = null;
		gameId = ''; games = []; closeEditor();
		await act(async () => { games = (await command('story.list', { shelfId: projectId })).stories; types = (await command('content.types.list', scope())).types; offset = 0; await loadItems(); });
	}
	function selectShelf(id: string) { if (id === projectId || locked) return; projectId = id; void selectProject(); }
	function selectStory(id: string) { if (id === gameId || locked) return; gameId = id; void loadScope(); }
	let loaded = $state(false);
	onMount(() => { void act(async () => {
		const params = new URLSearchParams(window.location.search), source = parseContentSource(params.get('source'));
		projects = (await command('shelf.list')).shelves;
		projectId = projects.some(project => project.id === params.get('project')) ? params.get('project')! : projects[0]?.id ?? '';
		if (!projectId) return;
		games = (await command('story.list', { shelfId: projectId })).stories;
		gameId = games.some(game => game.id === params.get('game')) ? params.get('game')! : '';
		types = (await command('content.types.list', scope())).types; await loadItems();
		if (!source) return;
		if (source.kind === 'content') { const result = await command('content.read', { ...scope(), ids: [source.id] }); if (!result.items?.[0]) throw new Error('Source document is unavailable on this shelf or story.'); setItem(result.items[0]); sourceRevision = source.revision; const history = await command('content.history', { projectId, ...(result.items[0].game_id ? { gameId } : {}), targetKind: 'item', id: source.id, limit: 50 }); historyRows = history.revisions; historyNext = history.nextBeforeRevision; historyOpen = true; }
		else if (source.kind === 'content-type') { const type = types.find(value => value.id === source.id); if (!type) throw new Error('Source type is unavailable on this shelf.'); setType(type); sourceRevision = source.revision; const history = await command('content.history', { projectId, targetKind: 'type', id: type.id, limit: 50 }); historyRows = history.revisions; historyNext = history.nextBeforeRevision; historyOpen = true; }
		else if (source.kind === 'canonical' && gameId) { canonicalKind = source.recordKind; canonicalId = source.id; sourceRevision = source.revision; editor = 'canonical'; }
	}).finally(() => { loaded = true; }); return () => onDirtyChange(false); });
	function setItem(item: ContentItem) {
		sourceRevision = null; selected = item; historyRows = []; historyNext = null; restoreReview = null; historyOpen = false; restoreConfirmation = false; organizeMode = null; typeId = item.type_id; title = item.title; description = item.description; folder = item.folder; slug = item.slug; dataText = JSON.stringify(item.data, null, 2); visibility = item.visibility; contextMode = item.gm_context_mode ?? ''; branchId = item.branch_id ?? ''; povCharacter = item.pov_character ?? ''; editor = 'item'; baseline = itemSnapshot();
	}
	async function openItem(id: string) { if (!leave()) return; await act(async () => setItem((await command('content.read', { ...scope(), ids: [id] })).items[0])); }
	function resetNewItem() {
		selected = null; organizeMode = null; typeId = types[0].id; title = ''; description = ''; folder = ''; slug = ''; dataText = JSON.stringify(types[0].definition.defaults, null, 2); visibility = 'gm'; contextMode = ''; branchId = ''; povCharacter = ''; editor = 'item'; baseline = itemSnapshot();
	}
	function newItem() { if (!leave() || !types.length) return; closeEditor(); resetNewItem(); }
	function discardItem() { if (selected) setItem(selected); else if (types.length) resetNewItem(); }
	function changeType() { dataText = JSON.stringify(selectedType?.definition.defaults ?? {}, null, 2); }
	async function saveItem() {
		await act(async () => {
			if (!selectedType) throw new Error('Select a content type.');
			const result = await command('content.write', { ...scope(), ...(selected ? { id: selected.id, expectedRevision: selected.revision } : {}), typeId, expectedTypeRevision: selected ? selected.type_revision : selectedType.revision, title, description, folder, slug, data: JSON.parse(dataText), visibility, gmContextMode: contextMode || null, branchId: branchId || null, povCharacter: povCharacter || null });
			setItem(result.item); offset = 0; await loadItems(); message = 'Document saved.';
		});
	}
	const typeDefault = (item: ContentItem) => types.find(type => type.id === item.type_id)?.definition.gmContextMode ?? 'searchable';
	const effectiveMode = (item: ContentItem) => item.gm_context_mode ?? typeDefault(item);
	const extensionOf = (item: ContentItem) => types.find(type => type.id === item.type_id)?.extension;
	async function setTreeMode(item: ContentItem, mode: string) {
		await act(async () => {
			const result = await command('content.update', { projectId, ...(item.game_id ? { gameId: item.game_id } : {}), id: item.id, expectedRevision: item.revision, expectedTypeRevision: item.type_revision, changes: { gmContextMode: mode || null } });
			items = items.map(value => value.id === item.id ? { ...value, ...result.item } : value);
			if (selected?.id === item.id) setItem(result.item);
			message = 'GM context saved.';
		});
	}
	async function setCanonicalTreeMode(record: Record<string, unknown>, mode: string) {
		const metadata = record.content_metadata as Record<string, unknown>;
		await act(async () => {
			const result = await command('content.canonical.edit', { projectId, gameId, kind: canonicalKind, id: String(record.id), expected: { metadataRevision: Number(metadata.revision), recordVersion: Number(record.server_version), adapterVersion: 1 }, metadata: { gmContextMode: mode || null } });
			canonicalRows = canonicalRows.map(value => value.id === record.id ? { ...result.record, content_metadata: result.envelope } : value);
			message = 'Canonical GM context saved.';
		});
	}
	async function organize(operation: 'move' | 'copy' | 'archive' | 'restore') {
		if (!selected) return;
		await act(async () => {
			const result = await command('content.organize', { ...scope(), id: selected!.id, expectedRevision: selected!.revision, expectedTypeRevision: selected!.type_revision, operation, ...(operation === 'restore' ? { confirmed: restoreConfirmation } : operation === 'archive' ? {} : { folder, slug }) });
			if (operation === 'archive') closeEditor(); else setItem(result.item);
			offset = 0; await loadItems(); message = operation === 'archive' ? 'Document archived; its history was kept.' : operation === 'copy' ? 'Document copied.' : operation === 'move' ? 'Document moved.' : 'Document restored.';
		});
	}
	async function beginOrganize(mode: 'move' | 'copy') { organizeMode = mode; await tick(); folderInput?.focus(); }
	/** Row ⋯ actions open the document first, then act on it. */
	async function rowAction(item: ContentItem, action: 'move' | 'copy' | 'archive' | 'history') {
		if (selected?.id !== item.id || editor !== 'item') { await openItem(item.id); if (selected?.id !== item.id) return; }
		if (action === 'archive') await organize('archive');
		else if (action === 'history') await loadHistory('item');
		else await beginOrganize(action);
	}
	async function confirmRestore() { restoreConfirmation = true; await organize('restore'); restoreDialogOpen = false; }
	function setType(type: ContentType | null) {
		editingType = type; typeDraft = JSON.stringify(type ? { key: type.key, extension: type.extension, name: type.name, definition: type.definition } : { key: 'gear', extension: 'gear', name: 'Gear', definition: gearExample }, null, 2);
		editor = 'type'; baseline = typeDraft; typeImpact = null; preview = null; previewMessage = ''; previewCompatible = true; historyRows = []; historyNext = null; restoreReview = null; historyOpen = false; clearReview = null;
	}
	function editType(type: ContentType | null) { if (leave()) { closeEditor(); setType(type); } }
	function discardType() { typeDraft = baseline; typeImpact = null; preview = null; previewMessage = ''; previewCompatible = true; clearReview = null; }
	async function saveType(previewOnly = false) {
		await act(async () => {
			const args = { ...JSON.parse(typeDraft), projectId, ...(editingType ? { id: editingType.id, expectedRevision: editingType.revision } : {}) };
			const checked = await command('content.types.preview', args); preview = checked.definition; typeImpact = checked.impact; previewCompatible = checked.compatible;
			if (!checked.compatible) { previewMessage = JSON.stringify(checked.conflicts, null, 2); return; }
			if (previewOnly) { previewMessage = 'Schema and layout are compatible with existing documents.'; return; }
			if (checked.requiresClearConfirmation) { clearReview = { definition: checked.definition, expectedSnapshot: checked.expectedSnapshot, draft: typeDraft }; return; }
			const result = await command('content.types.save', { ...args, expectedSnapshot: checked.expectedSnapshot }); types = (await command('content.types.list', scope())).types; editingType = result.type; typeDraft = JSON.stringify({ key: result.type.key, extension: result.type.extension, name: result.type.name, definition: result.type.definition }, null, 2); baseline = typeDraft; clearReview = null; previewMessage = ''; message = 'Content type saved.';
		});
	}
	async function confirmTypeClear() { if (!clearReview || !editingType || clearReview.draft !== typeDraft) return; await act(async () => { const args = { ...JSON.parse(clearReview!.draft), projectId, id: editingType!.id, expectedRevision: editingType!.revision, expectedSnapshot: clearReview!.expectedSnapshot, confirmedClear: true }; const result = await command('content.types.save', args); types = (await command('content.types.list', scope())).types; editingType = result.type; typeDraft = JSON.stringify({ key: result.type.key, extension: result.type.extension, name: result.type.name, definition: result.type.definition }, null, 2); baseline = typeDraft; clearReview = null; message = 'Reviewed layout clear saved as a new type revision.'; }); }
	async function loadHistory(targetKind: 'item' | 'type', more = false) { const id = targetKind === 'item' ? selected?.id : editingType?.id; if (!id) return; await act(async () => { const result = await command('content.history', { projectId, ...(targetKind === 'item' && gameId ? { gameId } : {}), targetKind, id, limit: 20, ...(more && historyNext ? { beforeRevision: historyNext } : {}) }); historyRows = more ? [...historyRows, ...result.revisions] : result.revisions; historyNext = result.nextBeforeRevision; restoreReview = null; historyOpen = true; }); }
	async function previewHistory(targetKind: 'item' | 'type', targetRevision: number) { const source = targetKind === 'item' ? selected : editingType; if (!source) return; await act(async () => { restoreReview = { ...(await command('content.history.previewRestore', { projectId, ...(targetKind === 'item' && gameId ? { gameId } : {}), targetKind, id: source.id, targetRevision, expectedRevision: source.revision })), targetKind, id: source.id }; }); }
	async function applyHistory() { const review = restoreReview; if (!review || !review.compatible || dirty) return; await act(async () => { const result = await command('content.history.restore', { projectId, ...(review.targetKind === 'item' && gameId ? { gameId } : {}), targetKind: review.targetKind, id: review.id, targetRevision: review.targetRevision, expectedRevision: review.currentRevision, expectedSnapshot: review.expectedSnapshot, confirmed: true }); if (review.targetKind === 'item') { setItem(result.item); offset = 0; await loadItems(); } else { types = (await command('content.types.list', scope())).types; editingType = result.type; typeDraft = JSON.stringify({ key: result.type.key, extension: result.type.extension, name: result.type.name, definition: result.type.definition }, null, 2); baseline = typeDraft; } historyRows = []; historyNext = null; restoreReview = null; historyOpen = false; message = 'Historical content restored as a new revision.'; }); }
	const historyKind = $derived<'item' | 'type'>(editor === 'type' ? 'type' : 'item');
	const historyReview: HistoryReview | null = $derived(restoreReview ? {
		revision: restoreReview.targetRevision,
		summary: `Current revision ${restoreReview.currentRevision}; ${restoreReview.affectedDocuments} documents checked for schema compatibility.`,
		diff: restoreReview.changes.map(change => ({ field: change.field, current: change.from, restored: change.to })),
		conflicts: restoreReview.conflicts,
		compatible: restoreReview.compatible,
	} : null);
	async function loadCanonical(append = false) {
		await act(async () => { const settings = await command('content.canonicalTypes.read', { projectId, kind: canonicalKind }); canonicalTypeMode = settings.definition.gmContextMode; const result = await command('content.canonical', { ...scope(), kind: canonicalKind, offset: canonicalOffset, includeHidden }); canonicalRows = append ? [...canonicalRows, ...result.records] : result.records; canonicalNext = result.nextCursor; editor = 'canonical'; canonicalId = ''; });
	}
	function browseCanonical(kind: CanonicalKind) { if (!leave()) return; closeEditor(); canonicalKind = kind; canonicalRows = []; canonicalOffset = 0; editor = 'canonical'; void loadCanonical(); }
	function switchCanonicalKind(next: string): boolean { if (locked) return false; canonicalKind = next as CanonicalKind; canonicalRows = []; canonicalOffset = 0; void loadCanonical(); return true; }
	function newCanonical(kind: CanonicalKind = canonicalKind) { if (leave()) { closeEditor(); canonicalKind = kind; editor = 'canonical'; canonicalId = '__new__'; canonicalDirty = false; } }
	function savedCanonical(value: import('$lib/contracts/canonicalContent').CanonicalView) { canonicalRows = [{ ...value.record, content_metadata: value.envelope }, ...canonicalRows.filter(row => row.id !== value.record.id)].filter(row => includeHidden || !(row.content_metadata as { hidden?: boolean })?.hidden); canonicalId = String(value.record.id); canonicalDirty = false; }
	function openCanonical(id: string) { if (leave()) { sourceRevision = null; canonicalId = id; canonicalDirty = false; } }
	function backToCanonicalList() { if (busy || canonicalBusy) return; confirmDiscard(() => { sourceRevision = null; canonicalId = ''; canonicalDirty = false; canonicalOffset = 0; void loadCanonical(); }); }
	function openTypeSettings(kind: CanonicalKind) { if (leave()) { closeEditor(); canonicalKind = kind; editor = 'canonical-type'; } }
	function openFolders() { if (leave()) { closeEditor(); editor = 'folders'; } }
	function openMigration() { if (leave()) { closeEditor(); editor = 'migration'; } }
	function openInLore(recordId: string) { if (!gameId || !leave()) return; app.openLore({ storyId: gameId, section: canonicalKind, recordId }); }
	const recordMode = (record: Record<string, unknown>) => String((record.content_metadata as Record<string, unknown>)?.gm_context_mode ?? '');
	function display(value: unknown) { return typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '—'; }
	function previewData() { try { return JSON.parse(dataText) as Record<string, unknown>; } catch { return {}; } }
	async function downloadContent() {
		await act(async () => {
			const bundle = await command('content.export', scope());
			const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
			const link = document.createElement('a'); link.href = url; link.download = 'MythEngine-content.json'; link.click(); URL.revokeObjectURL(url);
			message = 'Content snapshot exported.';
		});
	}
	async function uploadContent(event: Event) {
		const input = event.currentTarget as HTMLInputElement; const file = input.files?.[0];
		if (!file) return;
		await act(async () => {
			importReview = null; importBundle = null;
			if (file.size > 20_000_000) throw new Error('Content imports are limited to 20 MB.');
			const bundle: unknown = JSON.parse(await file.text());
			const review = await command('content.import.preview', { ...scope(), bundle }) as ImportReview;
			importBundle = bundle; importReview = review;
			notify(review.ready ? 'Review the snapshot below before importing.' : 'Resolve the listed conflicts before importing.', review.ready ? 'info' : 'warning');
		}); input.value = '';
	}
	async function confirmContentImport() {
		if (!importReview?.ready || !importBundle || dirty) return;
		await act(async () => {
			const next = await command('content.import.preview', { ...scope(), bundle: importBundle }) as ImportReview;
			if (JSON.stringify(next) !== JSON.stringify(importReview)) {
				importReview = next;
				notify('Destination content changed. Review the updated result before importing.', 'warning');
				return;
			}
			await command('content.import', { ...scope(), bundle: importBundle });
			importBundle = null; importReview = null;
			types = (await command('content.types.list', scope())).types; offset = 0; await loadItems(); message = 'Content imported with new document identities.';
		});
	}

	// Opening an editor below 1024px replaces the list, so start at the top and move focus to the editor; closing returns focus to whatever opened it.
	let docsEl = $state<HTMLElement | null>(null), editorHeading = $state<HTMLElement | null>(null);
	let editorOpener: HTMLElement | null = null;
	let shownEditor: typeof editor = 'none';
	$effect.pre(() => {
		if (editor !== 'none' && shownEditor === 'none') editorOpener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
	});
	$effect(() => {
		const current = editor, was = shownEditor;
		shownEditor = current;
		if (current !== 'none' && was === 'none') {
			if (window.matchMedia('(max-width: 1023px)').matches) void tick().then(() => { if (docsEl) docsEl.scrollTop = 0; editorHeading?.focus({ preventScroll: true }); });
		} else if (current === 'none' && was !== 'none') {
			const target = editorOpener; editorOpener = null;
			const focusLost = !document.activeElement || document.activeElement === document.body;
			if (focusLost && target?.isConnected && target.getClientRects().length) target.focus({ preventScroll: true });
		}
	});

	const editorTitle = $derived(
		editor === 'item' ? (selected ? selected.title : 'New document')
		: editor === 'type' ? (editingType ? editingType.name : 'New content type')
		: editor === 'folders' ? 'Manage folders'
		: editor === 'migration' ? 'Move story to another shelf'
		: editor === 'canonical-type' ? `${kindLabel(canonicalKind)} · Layout & defaults`
		: editor === 'canonical' ? kindLabel(canonicalKind) : '',
	);
	const editorPills = $derived.by(() => {
		const pills: { label: string; tone: Tone }[] = [];
		if (editor === 'item') {
			if (selectedType) pills.push({ label: selectedType.name, tone: 'neutral' });
			pills.push(visibility === 'gm' ? { label: 'GM only', tone: 'accent' } : { label: 'Public', tone: 'info' });
			if (selected?.deleted_at) pills.push({ label: 'Archived', tone: 'warning' });
			if (!writable) pills.push({ label: 'Shared', tone: 'neutral' });
		} else if (editor === 'type' && editingType) {
			pills.push({ label: `.${editingType.extension}`, tone: 'neutral' }, { label: `Rev ${editingType.revision}`, tone: 'neutral' });
		} else if (editor === 'folders') {
			pills.push({ label: gameId ? 'This story' : 'Shared documents', tone: 'neutral' });
		} else if (editor === 'migration' && storyTitle) {
			pills.push({ label: storyTitle, tone: 'neutral' });
		} else if (editor === 'canonical-type') {
			pills.push({ label: 'Built-in', tone: 'neutral' });
		} else if (editor === 'canonical') {
			pills.push({ label: canonicalId === '__new__' ? 'New record' : 'Story records', tone: 'neutral' });
		}
		if (dirty) pills.push({ label: 'Unsaved', tone: 'warning' });
		return pills;
	});
</script>

<svelte:window onbeforeunload={(event) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } }} />
<input type="file" accept="application/json,.json" hidden bind:this={importInput} onchange={uploadContent} />

<section class="docs" class:is-editing={editor !== 'none'} class:assistant-visible={assistantOpen && Boolean(projectId)} aria-label="Documents" bind:this={docsEl}>
	<div class="docs-inner">
		<div class="docs-header">
			<PageHeader title="Documents" subtitle="Rules, equipment and custom documents for a shelf or a single story.">
				{#snippet actions()}
					<Menu label="New">
						{#snippet trigger({ props })}
							{#if media.phone}
								<IconButton {...props} label="New" icon={Plus} variant="solid" disabled={locked || !projectId} />
							{:else}
								<Button {...props} icon={Plus} iconEnd={ChevronDown} disabled={locked || !projectId}>New</Button>
							{/if}
						{/snippet}
						<MenuItem label="Document" icon={FileText} hint={types.length ? undefined : 'Needs a type'} disabled={!types.length} onselect={newItem} />
						<MenuItem label="Content type" icon={Shapes} hint="Gear example" onselect={() => editType(null)} />
						<MenuItem label="Folder" icon={FolderPlus} onselect={openFolders} />
					</Menu>
					{#if media.phone}
						<IconButton label="Open Assistant" icon={Sparkles} disabled={!projectId} onclick={() => assistantOpen = true} />
					{:else}
						<Button variant="ghost" icon={Sparkles} aria-label="Open Assistant" disabled={!projectId} onclick={() => assistantOpen = true}>Assistant</Button>
					{/if}
					<Menu label="Document tools">
						{#snippet trigger({ props })}<IconButton {...props} label="More document tools" icon={Ellipsis} disabled={locked || !projectId} />{/snippet}
						<MenuItem label="Manage folders" icon={FolderCog} onselect={openFolders} />
						{#if gameId}<MenuItem label="Move story to another shelf" icon={ArrowRightLeft} onselect={openMigration} />{/if}
						<MenuSeparator />
						<MenuItem label="Export content" icon={Download} onselect={() => void downloadContent()} />
						<MenuItem label="Import content snapshot…" icon={Upload} onselect={() => importInput?.click()} />
					</Menu>
				{/snippet}
				{#snippet below()}
					<div class="docs-scope">
						<Menu label="Shelf and story" placement="bottom-start">
							{#snippet trigger({ props })}
								<Button {...props} variant="secondary" size="sm" icon={Library} iconEnd={ChevronDown} class="scope-trigger" title={scopeLabel} disabled={locked || !projects.length}><span class="scope-text">{scopeLabel}</span></Button>
							{/snippet}
							<MenuLabel text="Shelf" />
							{#each projects as project (project.id)}
								<MenuItem label={project.name ?? project.id} checked={project.id === projectId} onselect={() => selectShelf(project.id)} />
							{/each}
							<MenuSeparator />
							<MenuLabel text="Documents for" />
							<MenuItem label="Shared documents" checked={!gameId} onselect={() => selectStory('')} />
							{#each games as game (game.id)}
								<MenuItem label={game.title ?? game.id} checked={game.id === gameId} onselect={() => selectStory(game.id)} />
							{/each}
						</Menu>
						<span class="docs-busy ui-hint" role="status" aria-live="polite">{busy ? 'Loading…' : ''}</span>
					</div>
				{/snippet}
			</PageHeader>
		</div>

		{#if message}<Notice tone={messageTone} onDismiss={() => message = ''}><span class="pre">{message}</span></Notice>{/if}

		{#if importReview}
			{@const review = importReview}
			<ReviewPanel
				title="Review content import"
				counts={[{ label: 'Documents', value: review.itemCount }, { label: 'New types', value: review.newTypes }, { label: 'Existing types', value: review.reusedTypes }]}
				conflicts={review.conflicts.map(conflict => ({ message: conflict.message, sourceId: conflict.sourceId, destinationId: conflict.destinationId }))}
				ready={review.ready && !dirty && !canonicalBusy}
				{busy}
				confirmLabel="Import reviewed snapshot"
				onconfirm={confirmContentImport}
				oncancel={() => { importReview = null; importBundle = null; notify('Content import cancelled.'); }}
			>
				{#snippet destination()}
					<p class="ui-hint">Destination: {projects.find(project => project.id === review.projectId)?.name ?? review.projectId} › {review.gameId ? games.find(game => game.id === review.gameId)?.title ?? review.gameId : 'Shared documents'}</p>
					<p class="ui-hint">Imports create new document identities and remap document references. Conflicting types or paths stop the import without overwriting existing material. Use an empty shelf for a full copy.</p>
				{/snippet}
			</ReviewPanel>
		{/if}

		{#if loaded && !projectId}
			<EmptyState icon={Library} title="No shelf yet" description="Documents belong to a shelf. Create a shelf in the Library first.">
				{#snippet actions()}<Button onclick={() => app.selectWorkspace('library')}>Open Library</Button>{/snippet}
			</EmptyState>
		{:else}
			<div class="docs-grid">
				<aside class="list-pane" aria-label="Documents list">
					<div class="list-tools">
						<SearchInput bind:value={query} label="Search documents" placeholder="Search documents" onsubmit={() => { if (leave()) { offset = 0; void act(() => loadItems()); } }} />
						<Switch bind:checked={includeDeleted} label="Archived" disabled={locked} onchange={() => { offset = 0; void act(() => loadItems()); }} />
					</div>

					<Section title="Documents" count={items.length}>
						{#each folders as group (group)}
							{@const groupItems = items.filter(item => item.folder === group)}
							<details class="folder" open>
								<summary class="folder-summary">
									<ChevronRight size={14} class="folder-chevron" aria-hidden="true" />
									<Folder size={16} class="row-icon" aria-hidden="true" />
									<span class="folder-name">{group || 'Root'}</span>
									<span class="folder-count">{groupItems.length}</span>
								</summary>
								<ul class="rows">
									{#each groupItems as item}
										{@const mode = effectiveMode(item)}
										{@const rowWritable = item.game_id === (gameId || null)}
										<li class="row reveal-host" class:is-selected={editor === 'item' && selected?.id === item.id}>
											<button type="button" class="row-main" aria-current={editor === 'item' && selected?.id === item.id ? 'true' : undefined} disabled={locked} onclick={() => openItem(item.id)}>
												<FileText size={16} class="row-icon" aria-hidden="true" />
												<span class="row-text">
													<span class="row-title">{item.title}</span>
													<span class="row-meta ui-meta">
														<span>{item.slug}.{extensionOf(item) ?? ''}</span>
														{#if gameId && !item.game_id}<span>Shared</span>{/if}
														{#if item.deleted_at}<span>Archived</span>{/if}
													</span>
												</span>
												<Pill tone={mode === 'pinned' ? 'accent' : 'neutral'} icon={gmContextIcon(mode)} title="GM context: {gmContextLabel(mode)}{item.gm_context_mode ? '' : ' (type default)'}">{gmContextLabel(mode)}</Pill>
											</button>
											<Menu label="Actions for {item.title}">
												{#snippet trigger({ props })}<IconButton {...props} label="More actions for {item.title}" icon={Ellipsis} size="sm" class="reveal" disabled={locked} />{/snippet}
												<GmContextSelect variant="menu" value={item.gm_context_mode ?? ''} inherited={typeDefault(item)} disabled={locked || !!item.deleted_at || !rowWritable} onchange={value => void setTreeMode(item, value)} />
												<MenuSeparator />
												<MenuItem label="Move…" icon={FolderInput} disabled={!rowWritable || !!item.deleted_at} onselect={() => void rowAction(item, 'move')} />
												<MenuItem label="Copy…" icon={Copy} disabled={!rowWritable || !!item.deleted_at} onselect={() => void rowAction(item, 'copy')} />
												<MenuItem label="Archive" icon={Archive} disabled={!rowWritable || !!item.deleted_at} onselect={() => void rowAction(item, 'archive')} />
												<MenuItem label="History" icon={History} disabled={!rowWritable} onselect={() => void rowAction(item, 'history')} />
											</Menu>
										</li>
									{:else}
										<li class="row-empty ui-hint">No documents in this folder.</li>
									{/each}
								</ul>
							</details>
						{/each}
						{#if !items.length}<EmptyState compact icon={FileText} title={types.length ? 'No documents here yet.' : 'No documents yet. Create a content type, then a document.'} />{/if}
						{#if nextOffset !== null}<Button variant="ghost" size="sm" disabled={locked} onclick={() => { offset = nextOffset!; void act(() => loadItems(true)); }}>Load more documents</Button>{/if}
					</Section>

					<Section title="Content types" count={types.length}>
						<ul class="rows">
							{#each types as type (type.id)}
								<li class="row" class:is-selected={editor === 'type' && editingType?.id === type.id}>
									<button type="button" class="row-main" aria-current={editor === 'type' && editingType?.id === type.id ? 'true' : undefined} disabled={locked} onclick={() => editType(type)}>
										<Shapes size={16} class="row-icon" aria-hidden="true" />
										<span class="row-text"><span class="row-title">{type.name}</span><span class="row-meta ui-meta"><span>.{type.extension}</span></span></span>
										<Pill>Rev {type.revision}</Pill>
									</button>
								</li>
							{:else}
								<li class="row-empty ui-hint">No content types yet. Start from the Gear example under New.</li>
							{/each}
						</ul>
					</Section>

					<Section title="Built-in records">
						<ul class="rows">
							{#each builtInKinds as entry (entry.kind)}
								<li class="row" class:is-selected={(editor === 'canonical-type' || editor === 'canonical') && canonicalKind === entry.kind}>
									<button type="button" class="row-main" disabled={locked} onclick={() => openTypeSettings(entry.kind)}>
										<entry.icon size={16} class="row-icon" aria-hidden="true" />
										<span class="row-text"><span class="row-title">{entry.label}</span><span class="row-meta ui-meta"><span>Layout & defaults</span></span></span>
									</button>
									{#if gameId}<IconButton size="sm" label="Browse {entry.label.toLowerCase()} in this story" icon={List} disabled={locked} onclick={() => browseCanonical(entry.kind)} />{/if}
								</li>
							{/each}
						</ul>
						{#if gameId}<div class="list-actions"><Button variant="ghost" size="sm" icon={Plus} disabled={locked} onclick={() => newCanonical(canonicalKind)}>New record</Button></div>{/if}
					</Section>
				</aside>

				<div class="editor-pane">
					{#if editor === 'none'}
						<EmptyState icon={FileText} title="No document open" description="Choose a document from the list, or create a Gear type from the example. A Rules type with a longtext field holds rules text. Folders are logical paths such as Rules/Core.">
							{#snippet actions()}
								<Button icon={Shapes} disabled={locked} onclick={() => editType(null)}>Create a content type</Button>
								{#if types.length}<Button variant="ghost" icon={FileText} disabled={locked} onclick={newItem}>New document</Button>{/if}
							{/snippet}
						</EmptyState>
					{:else}
						<article class="editor" aria-labelledby="documents-editor-title">
							<header class="editor-head">
								<IconButton label="Back to documents" icon={ArrowLeft} class="editor-back" disabled={busy || canonicalBusy} onclick={requestCloseEditor} />
								<div class="editor-heading">
									<h2 id="documents-editor-title" class="editor-title" tabindex="-1" bind:this={editorHeading}>{editorTitle}</h2>
									{#if editorPills.length}<div class="editor-pills">{#each editorPills as pill, index (index)}<Pill tone={pill.tone}>{pill.label}</Pill>{/each}</div>{/if}
								</div>
								{#if editor === 'canonical' && canonicalId && canonicalId !== '__new__'}
									<Button variant="ghost" size="sm" icon={ExternalLink} onclick={() => openInLore(canonicalId)}>Open in Lore</Button>
								{/if}
								<IconButton label="Close editor" icon={X} class="editor-close" disabled={busy || canonicalBusy} onclick={requestCloseEditor} />
							</header>

							<div class="editor-body">
								{#if editor === 'item'}
									<div class="editor-grid" class:has-aside={!!selectedType}>
										<div class="editor-main">
											{#if selected?.cover_asset_id}
												<section class="cover" aria-label="Document cover">
													<p class="ui-label">Cover</p>
													{#if selected.visibility === 'public'}<img src={`/api/assets/${encodeURIComponent(selected.cover_asset_id)}?projectId=${encodeURIComponent(selected.project_id)}${selected.game_id ? `&gameId=${encodeURIComponent(selected.game_id)}` : ''}`} alt={`${selected.title} cover`} class="cover-img" />{:else}<p class="ui-hint">A private cover is attached. Author preview is not available yet.</p>{/if}
												</section>
											{/if}
											{#if !writable}<Notice tone="info">Shared shelf document. Switch to Shared documents to edit it.</Notice>{/if}
											{#if selected?.deleted_at}
												<Notice tone="warning" title="Archived">
													This document is archived. Review its content below before restoring.
													{#snippet actions()}{#if writable}<Button size="sm" icon={RotateCcw} disabled={busy} onclick={() => restoreDialogOpen = true}>Restore…</Button>{/if}{/snippet}
												</Notice>
											{/if}
											<fieldset class="form" disabled={busy || !writable || !!selected?.deleted_at}>
												<Field label="Content type">
													{#snippet children(f)}<select class="ui-select" id={f.id} bind:value={typeId} onchange={changeType} disabled={!!selected}>{#each types as type (type.id)}<option value={type.id}>{type.name}</option>{/each}</select>{/snippet}
												</Field>
												<Field label="Title">{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={title} />{/snippet}</Field>
												<Field label="Description">{#snippet children(f)}<textarea class="ui-textarea" id={f.id} bind:value={description} rows="2"></textarea>{/snippet}</Field>
												{#if organizeMode && selected}
													{@const mode = organizeMode}
													<section class="organize" aria-label={mode === 'move' ? 'Move document' : 'Copy document'}>
														<p class="organize-text">{mode === 'move' ? 'Change the folder or slug below, then move the document. Its identity and history are kept.' : 'Choose a folder and slug below for the copy. The copy gets a new identity.'}</p>
														{#if mode === 'move' && !pathOnlyEdits}<p class="ui-hint">Save or discard your other edits before moving.</p>{/if}
														<div class="row-actions">
															<Button variant="primary" size="sm" disabled={mode === 'move' ? !pathOnlyEdits : dirty && !pathOnlyEdits} onclick={() => void organize(mode)}>{mode === 'move' ? 'Move to folder / slug' : 'Copy to folder / slug'}</Button>
															<Button variant="ghost" size="sm" onclick={() => organizeMode = null}>Cancel</Button>
														</div>
													</section>
												{/if}
												<div class="pair">
													<Field label="Folder">{#snippet children(f)}<input class="ui-input" id={f.id} bind:this={folderInput} bind:value={folder} placeholder="Rules/Core" />{/snippet}</Field>
													<Field label="Slug">{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={slug} placeholder="core-rules" />{/snippet}</Field>
												</div>
												<div class="pair">
													<Field label="Audience">
														{#snippet children(f)}<select class="ui-select" id={f.id} bind:value={visibility}><option value="gm">GM only</option><option value="public">Public</option></select>{/snippet}
													</Field>
												</div>
												<GmContextSelect bind:value={contextMode} inherited={selectedType?.definition.gmContextMode ?? 'searchable'} label="GM context preference" />
												<div class="pair">
													<Field label="Branch ID (optional)">{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={branchId} placeholder="All branches" />{/snippet}</Field>
													<Field label="POV character (optional)">{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={povCharacter} placeholder="All POVs" />{/snippet}</Field>
												</div>
												<Field label="Document fields" hint="JSON, checked against the content type on save.">
													{#snippet children(f)}<textarea class="ui-code" id={f.id} aria-describedby={f.describedBy} bind:value={dataText} rows="14" spellcheck="false"></textarea>{/snippet}
												</Field>
											</fieldset>
										</div>
										{#if selectedType}
											<aside class="editor-aside" aria-label="Document preview">
												<p class="aside-title">Document preview</p>
												{#each selectedType.definition.layout.length ? selectedType.definition.layout : [{ title: 'Fields', fields: Object.keys(selectedType.definition.fields) }] as section}
													<div class="preview-section">
														<p class="preview-title">{section.title}</p>
														<dl>{#each section.fields as field}<div class="preview-row"><dt>{selectedType.definition.fields[field]?.label ?? field}</dt><dd>{display(previewData()[field])}</dd></div>{/each}</dl>
													</div>
												{/each}
											</aside>
										{/if}
									</div>
								{:else if editor === 'type'}
									<div class="editor-grid" class:has-aside={!!preview}>
										<div class="editor-main">
											<p class="ui-hint">Define fields, defaults and sections. Supported fields: text, longtext, number, boolean, enum, object, array and document reference (itemId). Layouts display plain text.</p>
											<fieldset class="form" disabled={busy}>
												<Field label="Type definition">
													{#snippet children(f)}<textarea class="ui-code" id={f.id} bind:value={typeDraft} rows="23" spellcheck="false"></textarea>{/snippet}
												</Field>
											</fieldset>
											{#if clearReview}
												<Notice tone="warning" title="Clear the saved layout?">
													Clear the saved layout for {editingType?.name}? The reviewed type revision stays in history.
													{#snippet actions()}
														<Button variant="primary" size="sm" disabled={busy || clearReview?.draft !== typeDraft} onclick={confirmTypeClear}>Confirm layout clear</Button>
														<Button variant="ghost" size="sm" onclick={() => clearReview = null}>Cancel</Button>
													{/snippet}
												</Notice>
											{/if}
											{#if typeImpact}<p class="ui-hint" role="status">This type has {typeImpact.total} active documents; {typeImpact.inherited} inherit its default. With the draft policy: {typeImpact.pinned} Pinned, {typeImpact.partial} Partial, about {typeImpact.estimatedTokens.toLocaleString()} preload tokens across documents before story, branch, and POV filtering.</p>{/if}
										</div>
										{#if preview}
											<aside class="editor-aside" aria-label="Layout preview">
												<p class="aside-title">Layout preview</p>
												{#if previewMessage}
													{#if previewCompatible}<Notice tone="success" variant="inline">{previewMessage}</Notice>{:else}<Notice tone="danger" title="Not compatible with existing documents"><pre class="ui-code">{previewMessage}</pre></Notice>{/if}
												{/if}
												{#each preview.layout.length ? preview.layout : [{ title: 'Fields', fields: Object.keys(preview.fields) }] as section}
													<div class="preview-section">
														<p class="preview-title">{section.title}</p>
														<dl>{#each section.fields as field}<div class="preview-row"><dt>{preview.fields[field]?.label ?? field}</dt><dd>{display(preview.defaults[field])}</dd></div>{/each}</dl>
													</div>
												{/each}
											</aside>
										{/if}
									</div>
								{:else if editor === 'migration'}
									<GameMigration {projectId} {gameId} {projects} onDirtyChange={value => canonicalDirty = value} onBusyChange={value => canonicalBusy = value} onMoved={async destination => { projectId = destination; await selectProject(); }} />
								{:else if editor === 'folders'}
									{#key projectId + gameId}<FolderManager {projectId} gameId={gameId || undefined} onChanged={async () => { offset = 0; await loadItems(); canonicalRows = []; }} onDirtyChange={(value) => canonicalDirty = value} onBusyChange={(value) => canonicalBusy = value} />{/key}
								{:else if editor === 'canonical-type'}
									{#key projectId + canonicalKind}<CanonicalTypeEditor {projectId} kind={canonicalKind} onDirtyChange={(value) => canonicalDirty = value} onBusyChange={(value) => canonicalBusy = value} />{/key}
								{:else if !canonicalId}
									<div class="canonical">
										<p class="ui-hint">These records use their existing canonical owners. Workspace metadata and kept history are linked to the same record.</p>
										<div class="canonical-tools">
											<Segmented label="Record kind" size="sm" options={builtInKinds.map(entry => ({ value: entry.kind, label: entry.label }))} value={canonicalKind} onchange={switchCanonicalKind} />
											<div class="canonical-tool-row">
												<Switch bind:checked={includeHidden} label="Include hidden" disabled={locked} onchange={() => { canonicalOffset = 0; void loadCanonical(); }} />
												<div class="row-actions">
													<Button variant="ghost" size="sm" icon={RotateCcw} disabled={locked} onclick={() => { if (leave()) { canonicalOffset = 0; void loadCanonical(); } }}>Refresh</Button>
													<Button size="sm" icon={Plus} disabled={locked} onclick={() => newCanonical(canonicalKind)}>New record</Button>
												</div>
											</div>
										</div>
										<ul class="rows">
											{#each canonicalRows as record}
												{@const explicit = recordMode(record)}
												{@const mode = explicit || canonicalTypeMode}
												{@const recordName = String(record.name ?? record.id)}
												{@const KindIcon = builtInKinds.find(entry => entry.kind === canonicalKind)?.icon ?? Users}
												<li class="row reveal-host">
													<button type="button" class="row-main" disabled={locked} onclick={() => openCanonical(String(record.id))}>
														<KindIcon size={16} class="row-icon" aria-hidden="true" />
														<span class="row-text">
															<span class="row-title">{recordName}</span>
															{#if (record.content_metadata as { hidden?: boolean })?.hidden}<span class="row-meta ui-meta"><span>Hidden</span></span>{/if}
														</span>
														<Pill tone={mode === 'pinned' ? 'accent' : 'neutral'} icon={gmContextIcon(mode)} title="GM context: {gmContextLabel(mode)}{explicit ? '' : ' (type default)'}">{gmContextLabel(mode)}</Pill>
													</button>
													<Menu label="Actions for {recordName}">
														{#snippet trigger({ props })}<IconButton {...props} label="More actions for {recordName}" icon={Ellipsis} size="sm" class="reveal" disabled={locked} />{/snippet}
														<GmContextSelect variant="menu" value={explicit as GmContextValue} inherited={canonicalTypeMode} disabled={locked} onchange={value => void setCanonicalTreeMode(record, value)} />
														<MenuSeparator />
														<MenuItem label="Edit" icon={FileText} onselect={() => openCanonical(String(record.id))} />
														<MenuItem label="Open in Lore" icon={ExternalLink} onselect={() => openInLore(String(record.id))} />
													</Menu>
												</li>
											{/each}
										</ul>
										{#if !canonicalRows.length && !busy}<EmptyState compact icon={builtInKinds.find(entry => entry.kind === canonicalKind)?.icon} title="No {kindLabel(canonicalKind).toLowerCase()} in this story yet." />{/if}
										{#if canonicalNext}<Button variant="ghost" size="sm" disabled={locked} onclick={() => { canonicalOffset = Number(canonicalNext); void loadCanonical(true); }}>Load more records</Button>{/if}
									</div>
								{:else}
									<div class="canonical">
										<div><Button variant="ghost" size="sm" icon={ArrowLeft} disabled={busy || canonicalBusy} onclick={backToCanonicalList}>All {kindLabel(canonicalKind).toLowerCase()}</Button></div>
										{#if canonicalId === '__new__'}
											<div class="pair">
												<Field label="Record kind" hint={canonicalDirty ? 'Discard the new record to change its kind.' : undefined}>
													{#snippet children(f)}<select class="ui-select" id={f.id} aria-describedby={f.describedBy} bind:value={canonicalKind} disabled={canonicalDirty}>{#each builtInKinds as entry (entry.kind)}<option value={entry.kind}>{entry.label}</option>{/each}</select>{/snippet}
												</Field>
											</div>
										{/if}
										{#key projectId + gameId + canonicalKind + canonicalId}<CanonicalContentEditor {projectId} {gameId} kind={canonicalKind} recordId={canonicalId === '__new__' ? '' : canonicalId} sourceRevision={sourceRevision ?? undefined} onDirtyChange={(value) => canonicalDirty = value} onSaved={savedCanonical} onBusyChange={(value) => canonicalBusy = value} />{/key}
									</div>
								{/if}
							</div>

							{#if editor === 'item'}
								<footer class="editor-foot">
									<Button variant="primary" disabled={busy || !writable || !!selected?.deleted_at} onclick={saveItem}>Save document</Button>
									<Button variant="ghost" disabled={busy || !dirty} onclick={discardItem}>Discard</Button>
									{#if selected}
										{@const current = selected}
										<Menu label="Document actions" placement="top-end">
											{#snippet trigger({ props })}<IconButton {...props} label="More document actions" icon={Ellipsis} disabled={busy} />{/snippet}
											<MenuItem label="Move…" icon={FolderInput} disabled={!writable || !!current.deleted_at} onselect={() => void beginOrganize('move')} />
											<MenuItem label="Copy…" icon={Copy} disabled={!writable || !!current.deleted_at} onselect={() => void beginOrganize('copy')} />
											<MenuItem label="Archive" icon={Archive} disabled={!writable || !!current.deleted_at || dirty} onselect={() => void organize('archive')} />
											<MenuItem label="History" icon={History} disabled={!writable || dirty} onselect={() => void loadHistory('item')} />
										</Menu>
									{/if}
								</footer>
							{:else if editor === 'type'}
								<footer class="editor-foot">
									<Button variant="primary" disabled={busy} onclick={() => saveType()}>Save content type</Button>
									<Button icon={Eye} disabled={busy} onclick={() => saveType(true)}>Preview schema and layout</Button>
									<Button variant="ghost" disabled={busy || !dirty} onclick={discardType}>Discard</Button>
									{#if editingType}<Button variant="ghost" icon={History} disabled={busy || dirty} onclick={() => loadHistory('type')}>History</Button>{/if}
								</footer>
							{/if}
						</article>
					{/if}
				</div>
			</div>
		{/if}
	</div>
</section>

<RevisionHistory
	open={historyOpen && (editor === 'item' || editor === 'type')}
	onClose={() => { historyOpen = false; restoreReview = null; }}
	title="{editorTitle} history"
	revisions={historyRows.map(entry => ({ revision: entry.revision, summary: entry.reason, at: entry.created_at, meta: entry.type_revision !== null ? `Type revision ${entry.type_revision}` : undefined, snapshot: entry.snapshot }))}
	selected={sourceRevision}
	review={historyReview}
	{busy}
	locked={dirty}
	hasMore={!!historyNext}
	onloadmore={() => loadHistory(historyKind, true)}
	message={messageTone === 'danger' ? message : ''}
	onselect={revision => previewHistory(historyKind, revision)}
	onrestore={applyHistory}
	oncancelreview={() => restoreReview = null}
/>

<ConfirmDialog
	open={restoreDialogOpen}
	title="Restore archived document?"
	body={`Restore “${selected?.title ?? ''}” at ${selected?.folder ?? ''}/${selected?.slug ?? ''}? This creates a new revision and keeps its history.`}
	confirmLabel="Restore"
	tone="default"
	{busy}
	onConfirm={confirmRestore}
	onCancel={() => { restoreDialogOpen = false; restoreConfirmation = false; }}
/>

<ConfirmDialog
	open={pendingDiscard !== null}
	title="Discard changes?"
	body="Your unsaved edits in this editor will be lost."
	confirmLabel="Discard changes"
	onConfirm={() => { const action = pendingDiscard; pendingDiscard = null; action?.(); }}
	onCancel={() => pendingDiscard = null}
/>

{#if assistantOpen && projectId}<AssistantPanel {projectId} {gameId} authoringDirty={dirty} onClose={() => assistantOpen = false} onOpenStoryEntry={!dirty && !busy && !canonicalBusy && gameId ? (id) => { assistantOpen = false; app.openStorySource(gameId, id); } : undefined} />{/if}

<style>
	.docs { height: 100%; overflow-y: auto; overscroll-behavior: contain; background: var(--bg-primary); color: var(--text-primary); }
	/* At 1400px and up the Assistant docks on the right (480px, no backdrop), as in StoryView; keep Documents beside it. */
	@media (min-width: 1400px) { .docs.assistant-visible { width: calc(100% - 480px); } }
	.docs-inner { display: flex; flex-direction: column; gap: var(--space-4); min-height: 100%; padding: var(--space-6) var(--gutter) var(--space-8); }
	.docs-scope { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); min-width: 0; }
	.docs-scope :global(.scope-trigger) { max-width: 100%; }
	.scope-text { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.docs-busy:empty { display: none; }
	.pre { white-space: pre-wrap; }

	.docs-grid { display: grid; gap: var(--space-6); min-width: 0; }
	.list-pane { display: grid; align-content: start; gap: var(--space-5); min-width: 0; }
	.list-tools { display: grid; gap: var(--space-2); }
	.list-actions { padding-top: var(--space-2); }

	.folder { min-width: 0; }
	.folder + .folder { margin-top: var(--space-2); }
	.folder-summary { display: flex; align-items: center; gap: var(--space-2); min-height: 32px; padding: 0 var(--space-2); border-radius: var(--r-md); color: var(--text-secondary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); list-style: none; user-select: none; }
	.folder-summary::-webkit-details-marker { display: none; }
	.folder-summary::marker { content: ''; }
	.folder-summary:hover { background: var(--tint-1); color: var(--text-primary); }
	.folder-summary :global(.folder-chevron) { flex-shrink: 0; color: var(--text-muted); transition: transform var(--dur-2) var(--ease-out); }
	.folder[open] > .folder-summary :global(.folder-chevron) { transform: rotate(90deg); }
	.folder-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.folder-count { flex-shrink: 0; color: var(--text-muted); font-size: var(--fs-12); font-variant-numeric: tabular-nums; }
	.folder .rows { padding-left: var(--space-4); }

	.rows { display: grid; gap: 2px; min-width: 0; }
	.row { display: flex; align-items: center; gap: var(--space-1); min-width: 0; border-radius: var(--r-md); }
	.row:hover, .row:focus-within { background: var(--tint-1); }
	.row.is-selected { background: var(--bg-tertiary); }
	.row.is-selected :global(.row-icon) { color: var(--text-accent); }
	.row-main { display: flex; flex: 1 1 auto; align-items: center; gap: var(--space-2); min-width: 0; min-height: 40px; padding: 6px var(--space-2); border-radius: var(--r-md); color: var(--text-primary); text-align: left; }
	.row-main:disabled { opacity: 0.6; }
	.row-main :global(.row-icon) { flex-shrink: 0; color: var(--text-muted); }
	.row-text { display: grid; flex: 1 1 auto; min-width: 0; }
	.row-title { overflow: hidden; color: var(--text-primary); font-size: var(--fs-13); line-height: var(--lh-tight); text-overflow: ellipsis; white-space: nowrap; }
	.row-meta { flex-wrap: nowrap; overflow: hidden; white-space: nowrap; }
	.row-empty { padding: 6px var(--space-2); }
	.row-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	.row :global(.ui-pill) { flex-shrink: 0; }

	.editor-pane { min-width: 0; }
	.editor { display: flex; flex-direction: column; min-width: 0; border-radius: var(--r-lg); background: var(--bg-secondary); overflow: clip; }
	.editor-head { position: sticky; top: 0; z-index: 3; display: flex; align-items: flex-start; gap: var(--space-2); padding: var(--space-4) var(--space-4) var(--space-3) var(--space-5); background: var(--bg-secondary); box-shadow: 0 1px 0 var(--border-secondary); }
	.editor-heading { display: grid; flex: 1 1 auto; gap: 6px; min-width: 0; padding-top: 4px; }
	.editor-title { color: var(--text-primary); font: var(--weight-medium) var(--fs-18) / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; overflow-wrap: anywhere; }
	.editor-title:focus { outline: none; }
	.editor-pills { display: flex; flex-wrap: wrap; gap: var(--space-1); }
	.editor-body { flex: 1 1 auto; min-width: 0; padding: var(--space-4) var(--space-5) var(--space-5); }
	.editor-foot { position: sticky; bottom: 0; z-index: 3; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding: var(--space-3) var(--space-5); background: var(--bg-secondary); box-shadow: 0 -1px 0 var(--border-secondary); }

	.editor-grid { display: grid; gap: var(--space-6); min-width: 0; }
	.editor-main { display: grid; align-content: start; gap: var(--space-4); min-width: 0; }
	.form { display: grid; gap: var(--space-4); min-width: 0; margin: 0; padding: 0; border: 0; }
	.pair { display: grid; gap: var(--space-4); min-width: 0; }
	.editor-aside { display: grid; align-content: start; gap: var(--space-3); min-width: 0; padding: var(--space-4); border-radius: var(--r-lg); background: var(--tint-1); }
	.aside-title { color: var(--text-secondary); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.preview-section { display: grid; gap: var(--space-2); min-width: 0; }
	.preview-title { color: var(--text-primary); font: var(--weight-strong) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.preview-row { display: grid; gap: 2px; min-width: 0; }
	dl { display: grid; gap: var(--space-2); margin: 0; }
	dt { color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); }
	dd { margin: 0; color: var(--text-primary); font-size: var(--fs-13); line-height: var(--lh-ui); white-space: pre-wrap; overflow-wrap: anywhere; }
	.cover { display: grid; gap: var(--space-2); }
	.cover-img { max-width: 100%; max-height: 18rem; border-radius: var(--r-lg); object-fit: contain; }
	.organize { display: grid; gap: var(--space-2); padding: var(--space-3) var(--space-4); border-radius: var(--r-md); background: var(--accent-soft); }
	.organize-text { color: var(--text-primary); font-size: var(--fs-13); line-height: var(--lh-ui); }

	.canonical { display: grid; gap: var(--space-4); min-width: 0; }
	.canonical-tools { display: grid; gap: var(--space-3); min-width: 0; }
	.canonical-tool-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2) var(--space-4); }

	@media (min-width: 640px) {
		.pair { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
	}
	/* Below 1024px one pane shows at a time: the list, or the open editor with Back. */
	@media (max-width: 1023px) {
		.docs.is-editing .list-pane, .docs.is-editing .docs-header { display: none; }
		.docs:not(.is-editing) .editor-pane { display: none; }
		.editor :global(.editor-close) { display: none; }
	}
	@media (min-width: 1024px) {
		.docs { overflow: hidden; }
		.docs-inner { height: 100%; min-height: 0; padding-bottom: 0; }
		.docs-grid { flex: 1 1 auto; min-height: 0; grid-template-columns: 300px minmax(0, 1fr); }
		.list-pane, .editor-pane { min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding-bottom: var(--space-8); }
		.list-pane { padding-right: var(--space-1); }
		.editor :global(.editor-back) { display: none; }
	}
	@media (min-width: 1280px) {
		.editor-grid.has-aside { grid-template-columns: minmax(0, 1fr) minmax(15rem, 20rem); }
		.editor-aside { position: sticky; top: calc(var(--space-12) + var(--space-8)); }
	}
	@media (max-width: 639px) {
		.docs-inner { padding-top: var(--space-4); }
		.docs.is-editing .docs-inner { padding-top: 0; }
		.editor { margin-inline: calc(var(--gutter) * -1); border-radius: 0; }
		.editor-head { padding-inline: var(--space-2) var(--space-3); }
		.editor-body { padding: var(--space-4); }
		.editor-foot { padding-inline: var(--space-4); }
		.row-main { min-height: var(--tap); }
	}
</style>
