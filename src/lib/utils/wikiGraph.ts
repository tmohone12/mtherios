/**
 * Deterministic, lightweight local graph layout for the Explore wiki browser.
 * Builds a bounded neighborhood around the selected page and places it on concentric rings.
 */

export interface WikiGraphPage {
	path: string;
	title: string;
	layer: string;
}

export interface WikiGraphEdge {
	from: string;
	to: string;
}

export interface WikiGraphNode {
	path: string;
	title: string;
	layer: string;
	x: number;
	y: number;
	degree: number;
	center: boolean;
}

export interface WikiGraph {
	nodes: WikiGraphNode[];
	edges: WikiGraphEdge[];
	width: number;
	height: number;
}

export interface LocalWikiGraphOptions {
	depth?: number;
	maxNodes?: number;
	width?: number;
	height?: number;
}

export function buildLocalWikiGraph(
	pages: readonly WikiGraphPage[],
	edges: readonly WikiGraphEdge[],
	focusPath: string | null | undefined,
	options: LocalWikiGraphOptions = {},
): WikiGraph {
	const width = options.width ?? 640;
	const height = options.height ?? 380;
	const maxNodes = Math.max(1, Math.floor(options.maxNodes ?? 18));
	const depth = Math.max(0, Math.floor(options.depth ?? 1));
	const pageByPath = new Map(pages.map((page) => [page.path, page]));
	const focus = (focusPath ? pageByPath.get(focusPath) : null) ?? pages[0] ?? null;
	if (!focus) return { nodes: [], edges: [], width, height };

	const adjacency = new Map<string, Set<string>>();
	const edgeSet = new Set<string>();
	const validEdges: WikiGraphEdge[] = [];
	for (const edge of edges) {
		if (!edge?.from || !edge?.to || edge.from === edge.to) continue;
		if (!pageByPath.has(edge.from) || !pageByPath.has(edge.to)) continue;
		const key = `${edge.from}\u0000${edge.to}`;
		if (edgeSet.has(key)) continue;
		edgeSet.add(key);
		validEdges.push({ from: edge.from, to: edge.to });
		if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Set());
		if (!adjacency.has(edge.to)) adjacency.set(edge.to, new Set());
		adjacency.get(edge.from)!.add(edge.to);
		adjacency.get(edge.to)!.add(edge.from);
	}

	const degreeFor = (path: string): number => adjacency.get(path)?.size ?? 0;
	const sortPaths = (paths: string[]): string[] => paths.sort((a, b) => {
		const degree = degreeFor(b) - degreeFor(a);
		if (degree !== 0) return degree;
		const title = (pageByPath.get(a)?.title ?? a).localeCompare(pageByPath.get(b)?.title ?? b);
		return title !== 0 ? title : a.localeCompare(b);
	});

	const distance = new Map<string, number>([[focus.path, 0]]);
	let frontier = [focus.path];
	for (let step = 0; step < depth && distance.size < maxNodes; step += 1) {
		const next: string[] = [];
		for (const path of frontier) {
			const neighbors = sortPaths([...(adjacency.get(path) ?? [])].filter((neighbor) => !distance.has(neighbor)));
			for (const neighbor of neighbors) {
				if (distance.size >= maxNodes) break;
				if (distance.has(neighbor)) continue;
				distance.set(neighbor, step + 1);
				next.push(neighbor);
			}
			if (distance.size >= maxNodes) break;
		}
		frontier = next;
		if (frontier.length === 0) break;
	}

	const ordered = [...distance.entries()]
		.sort(([pathA, distanceA], [pathB, distanceB]) => distanceA - distanceB
			|| (pageByPath.get(pathA)?.title ?? pathA).localeCompare(pageByPath.get(pathB)?.title ?? pathB)
			|| pathA.localeCompare(pathB))
		.map(([path]) => path);

	const selected = new Set(ordered);
	const centerX = Math.round(width / 2);
	const centerY = Math.round(height / 2);
	const radiusX = width * 0.37;
	const radiusY = height * 0.36;
	const nodes: WikiGraphNode[] = ordered.map((path, index) => {
		const page = pageByPath.get(path)!;
		if (path === focus.path) {
			return {
				path: page.path,
				title: page.title,
				layer: page.layer,
				x: centerX,
				y: centerY,
				degree: degreeFor(page.path),
				center: true,
			};
		}
		const ringIndex = index - 1;
		const ringCount = Math.max(1, ordered.length - 1);
		const angle = -Math.PI / 2 + (Math.PI * 2 * ringIndex) / ringCount;
		return {
			path: page.path,
			title: page.title,
			layer: page.layer,
			x: Math.round(centerX + Math.cos(angle) * radiusX),
			y: Math.round(centerY + Math.sin(angle) * radiusY),
			degree: degreeFor(page.path),
			center: false,
		};
	});

	const nodeEdges = validEdges.filter((edge) => selected.has(edge.from) && selected.has(edge.to));
	return { nodes, edges: nodeEdges, width, height };
}
