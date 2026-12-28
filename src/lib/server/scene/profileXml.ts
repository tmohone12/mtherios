/** The character vocabulary only needs a small subset of XML 1.0. No DTD, general
 * entities, instructions, namespaces, CDATA, or external resources are interpreted. */
export interface LibraryElement {
	tag: string;
	attrs: Record<string, string>;
	children: LibraryElement[];
	text: string;
	path: string;
	/** Spans in the unmodified source, so a Lore edit leaves siblings intact. */
	start: number;
	contentStart: number;
	contentEnd: number;
	end: number;
}

const invalidXmlChar = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u;
const entities = new Map([['amp', '&'], ['apos', "'"], ['quot', '"'], ['lt', '<'], ['gt', '>']]);

export function readLibraryXml(xml: string, file: string): LibraryElement {
	let offset = xml.startsWith('\uFEFF') ? 1 : 0, count = 0;
	const fail = (path: string, why: string): never => { throw new Error(`${path} near character ${offset}: ${why}`); };
	if (invalidXmlChar.test(xml)) fail(file, 'Invalid XML character');

	function take(pattern: RegExp): string {
		pattern.lastIndex = offset;
		const match = pattern.exec(xml);
		if (!match) return '';
		offset = pattern.lastIndex;
		return match[0];
	}
	const spaces = () => take(/[ \t\r\n]+/y);
	function decode(value: string, path: string) {
		return value.replace(/&(?:(amp|apos|quot|lt|gt|#[0-9]+|#x[\da-fA-F]+);)?/g, (_, key?: string) => {
			if (!key) return fail(path, 'Unknown or unescaped entity');
			const predefined = entities.get(key);
			if (predefined) return predefined;
			const n = key.startsWith('#x') ? parseInt(key.slice(2), 16) : Number(key.slice(1));
			if (n > 0x10ffff || invalidXmlChar.test(String.fromCodePoint(n))) return fail(path, 'Invalid character reference');
			return String.fromCodePoint(n);
		});
	}

	function comment(path: string) {
		if (!take(/<!--/y)) return false;
		const end = xml.indexOf('--', offset);
		if (end < 0 || xml[end + 2] !== '>') fail(path, 'Malformed XML comment');
		offset = end + 3;
		return true;
	}

	function element(parent: string, depth: number): LibraryElement {
		const start = offset;
		if (depth > 8 || ++count > 4096) fail(parent, 'Character library exceeds nesting or element limit');
		if (!take(/</y)) fail(parent, 'Expected an element');
		const tag = take(/[A-Za-z][A-Za-z0-9_]*/y);
		if (!tag) fail(parent, 'Expected a simple element name; declarations and instructions are forbidden');
		let path = parent + '/' + tag;
		const attrs: Record<string, string> = Object.create(null);
		let attrCount = 0;
		while (spaces() && !xml.startsWith('>', offset) && !xml.startsWith('/>', offset)) {
			const name = take(/[A-Za-z][A-Za-z0-9_]*/y);
			if (!name || ++attrCount > 16) fail(path, 'Unexpected attribute');
			if (Object.hasOwn(attrs, name)) fail(path, 'Duplicate attribute ' + name);
			if (!take(/[ \t\r\n]*=[ \t\r\n]*/y)) fail(path, 'Missing = for ' + name);
			const quoted = take(/"[^"<]*"|'[^'<]*'/y);
			if (!quoted) fail(path, 'Missing or malformed value for ' + name);
			const value = decode(quoted.slice(1, -1).replace(/\r\n|[\r\n\t]/g, ' '), path + '/@' + name);
			attrs[name] = value;
			if (['id', 'entityId', 'ref'].includes(name) && /^[\w.:-]{1,160}$/.test(value)) path += '[' + value + ']';
		}
		const closed = take(/\/>/y);
		if (!closed && !take(/>/y)) fail(path, 'Malformed start tag');
		const node: LibraryElement = {
			tag, attrs, children: [], text: '', path, start, contentStart: offset, contentEnd: offset, end: offset,
		};
		if (closed) return node;
		while (offset < xml.length) {
			if (comment(path)) continue;
			if (take(/<\//y)) {
				node.contentEnd = offset - 2;
				if (take(/[A-Za-z][A-Za-z0-9_]*/y) !== tag || !take(/[ \t\r\n]*>/y)) fail(path, 'Mismatched closing tag');
				node.end = offset;
				return node;
			}
			if (xml[offset] === '<') node.children.push(element(path, depth + 1));
			else {
				const value = take(/[^<]+/y);
				if (value.includes(']]>')) fail(path, 'Invalid text');
				node.text += decode(value.replace(/\r\n?/g, '\n'), path);
			}
		}
		return fail(path, 'Missing closing tag');
	}

	if (xml.startsWith('<?xml', offset)) {
		if (!take(/<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"UTF-8"|'UTF-8'))?[ \t\r\n]*\?>/iy)) {
			fail(file, 'Expected XML 1.0, UTF-8');
		}
	}
	const padding = () => { spaces(); while (comment(file)) spaces(); };
	padding();
	const root = element(file, 1);
	padding();
	if (offset !== xml.length) fail(file, 'Unexpected content after root');
	return root;
}
