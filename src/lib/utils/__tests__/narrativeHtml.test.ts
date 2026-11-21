import { describe, expect, it } from 'vitest';
import { formatNarrative } from '../narrativeHtml';

describe('formatNarrative', () => {
	it('wraps quoted dialogue in a single highlighted span', () => {
		const html = formatNarrative('The guard says, "Hold the gate." Then he waits.');

		expect(html).toContain('class="dialogue"');
		expect(html).toContain('&ldquo;Hold the gate.&rdquo;');
	});

	it('uses the same dialogue class for different speakers while retaining attribution', () => {
		const html = formatNarrative(
			'Ned said, "Hold."\n\n"Needle first," Arya whispered.\n\n"Who goes there?"',
			['Ned Stark', 'Arya Stark'],
		);

		expect(html).toContain('class="dialogue" data-speaker="Ned Stark" title="Ned Stark"');
		expect(html).toContain('class="dialogue" data-speaker="Arya Stark" title="Arya Stark"');
		expect((html.match(/class="dialogue"/g) ?? []).length).toBe(3);
		expect(html).not.toContain('dialogue-tone-');
	});

	it('detects speaker labels before quoted lines', () => {
		const html = formatNarrative('Tyrion Lannister: "I drink and I know things."', ['Tyrion Lannister']);

		expect(html).toContain('class="dialogue" data-speaker="Tyrion Lannister"');
	});

	it('handles curly smart quotes from model output', () => {
		const html = formatNarrative('Arya says, \u201cNeedle first.\u201d', ['Arya Stark']);

		expect(html).toContain('class="dialogue" data-speaker="Arya Stark"');
		expect(html).toContain('&ldquo;Needle first.&rdquo;');
	});

	it('escapes prose, dialogue, and dice descriptions before returning html', () => {
		const html = formatNarrative(
			'<img src=x onerror=alert(1)> "A <sharp> word."\n\n{{dice:1d20|12|14|10|pass|Stealth|<b>Quiet</b>}}',
		);

		expect(html).not.toContain('<img');
		expect(html).not.toContain('<sharp>');
		expect(html).not.toContain('<b>Quiet</b>');
		expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
		expect(html).toContain('&ldquo;A &lt;sharp&gt; word.&rdquo;');
		expect(html).toContain('&lt;b&gt;Quiet&lt;/b&gt;');
	});

	it('renders paragraphs as bare <p> elements so the reader styles apply', () => {
		expect(formatNarrative('The rain eased.\n\nSmoke rose from the forge.'))
			.toBe('<p>The rain eased.</p><p>Smoke rose from the forge.</p>');
		expect(formatNarrative('First line\nsecond line')).toBe('<p>First line<br/>second line</p>');
	});

	it('renders a paragraph wrapped in single asterisks as an aside without the asterisks', () => {
		const html = formatNarrative('*Dear Jon, the wall is cold and I miss you.*\n\nHe folded the letter.');

		expect(html).toBe('<p class="aside">Dear Jon, the wall is cold and I miss you.</p><p>He folded the letter.</p>');
		expect(formatNarrative('*Come home*, she wrote. *Soon.*')).not.toContain('class="aside"');
		expect(formatNarrative('**Bold claim**')).not.toContain('class="aside"');
	});

	it('keeps dialogue spans inside an aside', () => {
		const html = formatNarrative('*Arya says, "Needle first."*', ['Arya Stark']);

		expect(html).toBe('<p class="aside">Arya says, <span class="dialogue" data-speaker="Arya Stark" title="Arya Stark">&ldquo;Needle first.&rdquo;</span></p>');
	});

	it('turns inline *x* into <em> on escaped text only', () => {
		expect(formatNarrative('She was *very* tired.')).toBe('<p>She was <em>very</em> tired.</p>');
		expect(formatNarrative('A *<b>bold</b>* move.')).toBe('<p>A <em>&lt;b&gt;bold&lt;/b&gt;</em> move.</p>');
		expect(formatNarrative('Fear & *dread* & rain.')).toBe('<p>Fear &amp; <em>dread</em> &amp; rain.</p>');
	});

	it('leaves double and unmatched asterisks literal', () => {
		expect(formatNarrative('A **loud** knock.')).toBe('<p>A **loud** knock.</p>');
		expect(formatNarrative('Two * three is six.')).toBe('<p>Two * three is six.</p>');
		expect(formatNarrative('The *gate opened.')).toBe('<p>The *gate opened.</p>');
		expect(formatNarrative('Not * spaced * out.')).toBe('<p>Not * spaced * out.</p>');
	});

	it('never lets emphasis cross a dialogue span or a paragraph', () => {
		const html = formatNarrative('*He said "stay *close*" and *left.');

		expect(html).not.toContain('<em>');
		expect(html).toContain('<span class="dialogue">&ldquo;stay *close*&rdquo;</span>');
		expect(formatNarrative('A *first\n\nsecond* line.')).toBe('<p>A *first</p><p>second* line.</p>');
		expect(formatNarrative('A *split\nline* here.')).toBe('<p>A *split<br/>line* here.</p>');
	});

	it('still renders legacy dice markers as a .dice-card with an icon instead of emoji', () => {
		const html = formatNarrative('{{dice:1d20+3|14|17|15|pass|Persuasion|<i>Charm</i> the guard|crit-success}}');

		expect(html).toContain('class="dice-card dice-crit-success"');
		expect(html).toContain('class="dice-card-label">Persuasion check<');
		expect(html).toContain('class="dice-card-total">17<');
		expect(html).toContain('1d20+3 (14+3) vs DC 15');
		expect(html).toContain('class="dice-card-outcome">Critical success<');
		expect(html).toContain('&lt;i&gt;Charm&lt;/i&gt; the guard');
		expect(html).toContain('<svg class="dice-roll-icon"');
		expect(html).not.toContain('&#127922;');
		expect(html).not.toMatch(/\p{Extended_Pictographic}/u);
	});
});

describe('formatNarrative with a whole cast as speakers', () => {
	// A long campaign passes every character (180+) for every passage; most never appear near a quote.
	const cast = [
		'Lord Symon Santagar', 'Ser Barristan Selmy', 'Daenerys Targaryen', 'Tyrion Lannister', 'Varys', 'Élaena Vaedar',
		...Array.from({ length: 200 }, (_, index) => `Lord Extra Bannerman${index}`),
	];

	it('still finds the speaker by a titled name, a core name, a first name or an accented name', () => {
		const html = formatNarrative([
			'Lord Symon Santagar said, "The law is plain."',
			'"Then read it," Barristan said.',
			'Tyrion Lannister: "I have read it twice."',
			'"Enough," said Élaena Vaedar.',
		].join('\n\n'), cast);
		for (const speaker of ['Lord Symon Santagar', 'Ser Barristan Selmy', 'Tyrion Lannister', 'Élaena Vaedar']) expect(html).toContain(`data-speaker="${speaker}"`);
	});

	it('gives the same speakers on a second pass and for an equal list built separately', () => {
		const text = 'Varys smiled. "Little birds," he said.\n\n"Dragons," Daenerys Targaryen answered.';
		const first = formatNarrative(text, cast);
		expect(formatNarrative(text, cast)).toBe(first);
		expect(formatNarrative(text, [...cast])).toBe(first);
		expect(first).toContain('data-speaker="Daenerys Targaryen"');
		// A quote with no cast member nearby has no speaker.
		expect(formatNarrative('The wind said nothing. "Who goes there?"', cast)).not.toContain('data-speaker');
	});
});
