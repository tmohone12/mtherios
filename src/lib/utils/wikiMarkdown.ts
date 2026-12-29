/**
 * Safe Markdown rendering for the GM wiki browser.
 * Uses marked's lexer for structure, renders every token to escaped HTML itself and only
 * emits links for allowed schemes. Wikilinks resolve to clickable page links (or a quiet
 * unresolved marker) and never execute caller-supplied HTML.
 */
import { marked, type Token, type Tokens } from 'marked';

export type WikiLinkResolver = (target: string) => string | null | undefined;

const WIKILINK_RE = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g;

export function escapeWikiHtml(value: unknown): string {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function safeHref(raw: string | null | undefined): string | null {
	const value = String(raw ?? '').trim();
	if (!value) return null;
	if (value.startsWith('#') || value.startsWith('/') || value.startsWith('./') || value.startsWith('../')) return value;
	try {
		const url = new URL(value);
		return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? value : null;
	} catch {
		return null;
	}
}

function renderText(value: string, resolveLink?: WikiLinkResolver): string {
	let out = '';
	let last = 0;
	WIKILINK_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = WIKILINK_RE.exec(value)) !== null) {
		out += escapeWikiHtml(value.slice(last, match.index)).replace(/\n/g, '<br>');
		const rawTarget = match[1]?.trim() ?? '';
		const label = (match[2]?.trim() || rawTarget).trim();
		const resolved = rawTarget ? resolveLink?.(rawTarget) : null;
		if (resolved) {
			out += `<a class="wiki-link" href="#wiki-${encodeURIComponent(resolved)}" data-wiki-path="${escapeWikiHtml(resolved)}">${escapeWikiHtml(label)}</a>`;
		} else {
			out += `<span class="wiki-link is-missing" title="No page matches ${escapeWikiHtml(rawTarget)}">${escapeWikiHtml(label)}</span>`;
		}
		last = match.index + match[0].length;
	}
	out += escapeWikiHtml(value.slice(last)).replace(/\n/g, '<br>');
	return out;
}

function renderInlineTokens(tokens: readonly Token[] | undefined, resolveLink?: WikiLinkResolver): string {
	return (tokens ?? []).map((token) => renderInlineToken(token, resolveLink)).join('');
}

function renderInlineToken(token: Token, resolveLink?: WikiLinkResolver): string {
	switch (token.type) {
		case 'text': {
			const textToken = token as Tokens.Text;
			if (textToken.tokens?.length) return renderInlineTokens(textToken.tokens, resolveLink);
			return renderText(textToken.text ?? '', resolveLink);
		}
		case 'escape':
			return escapeWikiHtml((token as Tokens.Escape).text ?? '');
		case 'strong':
			return `<strong>${renderInlineTokens(token.tokens, resolveLink)}</strong>`;
		case 'em':
			return `<em>${renderInlineTokens(token.tokens, resolveLink)}</em>`;
		case 'del':
			return `<del>${renderInlineTokens(token.tokens, resolveLink)}</del>`;
		case 'codespan':
			return `<code>${escapeWikiHtml((token as Tokens.Codespan).text ?? '')}</code>`;
		case 'br':
			return '<br>';
		case 'link': {
			const link = token as Tokens.Link;
			const label = renderInlineTokens(link.tokens, resolveLink) || escapeWikiHtml(link.text ?? '');
			const href = safeHref(link.href);
			if (!href) return label;
			const external = /^https?:/i.test(href);
			return `<a class="wiki-external-link" href="${escapeWikiHtml(href)}"${external ? ' target="_blank" rel="noopener noreferrer"' : ''}>${label}</a>`;
		}
		case 'image': {
			const image = token as Tokens.Image;
			const alt = image.text?.trim() || 'image';
			return `<span class="wiki-image-alt">${escapeWikiHtml(alt)}</span>`;
		}
		case 'html':
			return escapeWikiHtml((token as Tokens.HTML).text ?? '');
		default:
			if ('tokens' in token && Array.isArray(token.tokens) && token.tokens.length) {
				return renderInlineTokens(token.tokens, resolveLink);
			}
			if ('text' in token && typeof token.text === 'string') return renderText(token.text, resolveLink);
			return '';
	}
}

function renderList(item: Tokens.List, resolveLink?: WikiLinkResolver): string {
	const tag = item.ordered ? 'ol' : 'ul';
	const start = item.ordered && typeof item.start === 'number' && item.start !== 1 ? ` start="${item.start}"` : '';
	const items = (item.items ?? []).map((entry) => {
		const blocks = (entry.tokens ?? []).map((token) => renderBlockToken(token, resolveLink, true)).join('');
		return `<li>${blocks}</li>`;
	}).join('');
	return `<${tag}${start}>${items}</${tag}>`;
}

function renderTable(token: Tokens.Table, resolveLink?: WikiLinkResolver): string {
	const header = (token.header ?? []).map((cell) => `<th>${renderInlineTokens(cell.tokens, resolveLink) || renderText(cell.text ?? '', resolveLink)}</th>`).join('');
	const rows = (token.rows ?? []).map((row) => `<tr>${row.map((cell) => `<td>${renderInlineTokens(cell.tokens, resolveLink) || renderText(cell.text ?? '', resolveLink)}</td>`).join('')}</tr>`).join('');
	return `<div class="wiki-table-wrap"><table><thead><tr>${header}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function renderBlockToken(token: Token, resolveLink?: WikiLinkResolver, inlineOnly = false): string {
	switch (token.type) {
		case 'space':
		case 'def':
			return '';
		case 'heading': {
			const heading = token as Tokens.Heading;
			const depth = Math.max(1, Math.min(6, heading.depth || 1));
			return `<h${depth}>${renderInlineTokens(heading.tokens, resolveLink) || renderText(heading.text ?? '', resolveLink)}</h${depth}>`;
		}
		case 'paragraph': {
			const paragraph = token as Tokens.Paragraph;
			const inner = renderInlineTokens(paragraph.tokens, resolveLink) || renderText(paragraph.text ?? '', resolveLink);
			return inlineOnly ? inner : `<p>${inner}</p>`;
		}
		case 'text': {
			const text = token as Tokens.Text;
			const inner = text.tokens?.length ? renderInlineTokens(text.tokens, resolveLink) : renderText(text.text ?? text.raw ?? '', resolveLink);
			return inlineOnly ? inner : `<p>${inner}</p>`;
		}
		case 'code': {
			const code = token as Tokens.Code;
			const language = code.lang?.trim() ? ` class="language-${escapeWikiHtml(code.lang.trim())}"` : '';
			return `<pre><code${language}>${escapeWikiHtml(code.text ?? '')}</code></pre>`;
		}
		case 'blockquote':
			return `<blockquote>${(token.tokens ?? []).map((child) => renderBlockToken(child, resolveLink)).join('')}</blockquote>`;
		case 'list':
			return renderList(token as Tokens.List, resolveLink);
		case 'list_item':
			return (token.tokens ?? []).map((child) => renderBlockToken(child, resolveLink, true)).join('');
		case 'table':
			return renderTable(token as Tokens.Table, resolveLink);
		case 'hr':
			return '<hr>';
		case 'html':
			// Raw HTML in generated or imported markdown is shown as inert text.
			return `<p>${escapeWikiHtml((token as Tokens.HTML).text ?? '')}</p>`;
		default:
			if ('tokens' in token && Array.isArray(token.tokens) && token.tokens.length) {
				return renderInlineTokens(token.tokens, resolveLink);
			}
			if ('text' in token && typeof token.text === 'string') return renderText(token.text, resolveLink);
			return '';
	}
}

export function renderWikiMarkdown(markdown: string | null | undefined, resolveLink?: WikiLinkResolver): string {
	const source = String(markdown ?? '');
	if (!source.trim()) return '';
	const tokens = marked.lexer(source, { gfm: true, breaks: false });
	return tokens.map((token) => renderBlockToken(token, resolveLink)).join('');
}
