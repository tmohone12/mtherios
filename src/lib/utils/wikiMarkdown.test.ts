import { describe, expect, it } from 'vitest';
import { renderWikiMarkdown } from './wikiMarkdown';

const resolve = (target: string) => target === 'Mira' ? 'wiki/characters/mira--abc12345.md' : null;

describe('renderWikiMarkdown', () => {
	it('renders headings, lists, code and tables as escaped HTML', () => {
		const html = renderWikiMarkdown([
			'# Index',
			'',
			'- one **two**',
			'- `three`',
			'',
			'| A | B |',
			'| --- | --- |',
			'| 1 | 2 |',
			'',
			'```js',
			'const x = 1 < 2;',
			'```',
		].join('\n'), resolve);
		expect(html).toContain('<h1>Index</h1>');
		expect(html).toContain('<ul><li>one <strong>two</strong></li><li><code>three</code></li></ul>');
		expect(html).toContain('<table>');
		expect(html).toContain('<td>2</td>');
		expect(html).toContain('<pre><code class="language-js">const x = 1 &lt; 2;</code></pre>');
	});

	it('turns resolved wikilinks into navigable links and marks missing targets', () => {
		const html = renderWikiMarkdown('See [[Mira|the scout]] and [[Unknown Place]].', resolve);
		expect(html).toContain('data-wiki-path="wiki/characters/mira--abc12345.md"');
		expect(html).toContain('>the scout</a>');
		expect(html).toContain('class="wiki-link is-missing"');
		expect(html).toContain('>Unknown Place</span>');
		expect(html).not.toContain('data-wiki-path="Unknown');
	});

	it('never emits raw script tags or unsafe link schemes', () => {
		const html = renderWikiMarkdown([
			'<script>alert(1)</script>',
			'',
			'[click](javascript:alert(1))',
			'',
			'[safe](https://example.test/path)',
			'',
			'<img src=x onerror=alert(1)>',
		].join('\n'));
		expect(html).not.toContain('<script>');
		expect(html).not.toContain('<img');
		expect(html).not.toContain('href="javascript:');
		expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
		expect(html).toContain('href="https://example.test/path"');
		expect(html).toContain('rel="noopener noreferrer"');
		expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
	});
});
