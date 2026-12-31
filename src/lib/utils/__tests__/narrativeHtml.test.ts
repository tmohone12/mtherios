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

	it('keeps a speech gold across a paragraph break, with curly or straight quotes', () => {
		const curly = formatNarrative('Ysra said, \u201cThe lamp burns for places we have forgotten.\n\nSpeak a name it knows.\u201d Then she waited.', ['Ysra Vale']);
		expect(curly).toContain('<span class="dialogue" data-speaker="Ysra Vale" title="Ysra Vale">&ldquo;The lamp burns for places we have forgotten.</span>');
		expect(curly).toContain('<p><span class="dialogue" data-speaker="Ysra Vale" title="Ysra Vale">Speak a name it knows.&rdquo;</span> Then she waited.</p>');

		const straight = formatNarrative('Orren said, "Keep the scrap.\n\nThe council paid me."', ['Orren']);
		expect(straight.match(/class="dialogue"/g)).toHaveLength(2);
		expect(straight).toContain('Keep the scrap.');
		expect(straight).toContain('The council paid me.');
	});

	it('closes a curly speech that a narrator ends with a straight quote', () => {
		const html = formatNarrative('She said, \u201cStay close."');
		expect(html).toContain('<span class="dialogue">&ldquo;Stay close.&rdquo;</span>');
	});

	it('marks an unfinished spoken line while the narrator is still writing it', () => {
		const html = formatNarrative('Ysra lifts the shutter. \u201cThe lamp burns');
		expect(html).toContain('Ysra lifts the shutter. <span class="dialogue">&ldquo;The lamp burns</span>');
		expect(html).not.toContain('&rdquo;');
	});

	it('leaves apostrophes, inch marks, and Markdown emphasis outside speech', () => {
		expect(formatNarrative("Orren's boat is 12\" long.")).toBe("<p>Orren's boat is 12\" long.</p>");
		expect(formatNarrative('She was *very* tired.')).toBe('<p>She was <em>very</em> tired.</p>');
		const marked = formatNarrative('**"Run,"** she said.');
		expect(marked).toContain('<span class="dialogue">&ldquo;Run,&rdquo;</span>');
		expect(marked).toContain('**');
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

describe('formatNarrative speaker portraits', () => {
	const speakers = ['Ned Stark', 'Arya Stark', 'Varys'];
	const passage = 'Ned said, "Hold."\n\n"Needle first," Arya whispered.\n\nNed said, "Not today."\n\n"Stick them," Arya answered.';
	const portraits = (speaker: string) => speaker === 'Ned Stark' ? '/api/assets/ned.png' : speaker === 'Arya Stark' ? null : undefined;
	const count = (html: string, needle: string) => html.split(needle).length - 1;

	it('places the speaker beside every attributed quote, including a return to the conversation', () => {
		const html = formatNarrative(passage, speakers, { speakerPortrait: portraits });

		expect(count(html, 'data-speaker="Ned Stark"')).toBe(2);
		expect(count(html, 'src="/api/assets/ned.png"')).toBe(2);
		expect(html).toContain('<img src="/api/assets/ned.png" alt="Ned Stark" width="56" height="56" loading="lazy" decoding="async"/></span>&#8288;<span class="dialogue" data-speaker="Ned Stark" title="Ned Stark">&ldquo;Hold.&rdquo;');
		expect(html).toContain('</span>&#8288;<span class="dialogue" data-speaker="Ned Stark" title="Ned Stark">&ldquo;Not today.&rdquo;</span></p>');
		expect(html).toContain('</span>&#8288;<span class="dialogue" data-speaker="Arya Stark" title="Arya Stark">&ldquo;Stick them,&rdquo;</span> Arya answered.</p>');
	});

	it('shows initials in the same shape for a speaker without a portrait', () => {
		const html = formatNarrative(passage, speakers, { speakerPortrait: portraits });

		expect(count(html, 'aria-label="Arya Stark"')).toBe(2);
		expect(html).toContain('<span class="speaker-portrait" role="img" aria-label="Arya Stark"><span class="speaker-initials" aria-hidden="true">AS</span></span>&#8288;<span class="dialogue" data-speaker="Arya Stark" title="Arya Stark">&ldquo;Needle first,&rdquo;');
		// The portrait keeps the initials underneath, so a slow or broken image leaves the same shape.
		expect(html).toContain('<span class="speaker-portrait"><span class="speaker-initials" aria-hidden="true">NS</span><img ');
		expect(count(html, 'class="speaker-portrait"')).toBe(4);
	});

	it('shows nothing for a speaker the lookup does not answer for, and keeps the attribution', () => {
		const html = formatNarrative('Varys said, "Little birds."', speakers, { speakerPortrait: portraits });

		expect(html).toContain('data-speaker="Varys"');
		expect(html).not.toContain('speaker-portrait');
	});

	it('uses a single named focus for a pronoun tag and its continuation, then resets', () => {
		const text = 'Sanilo’s hand rests on the rail. She smiles.\n\n“Wait,” she murmurs. “Listen.”\n\n“Who?”';
		const html = formatNarrative(text, ['Sanilo'], { speakerPortrait: () => '/sanilo.png' });
		expect(count(html, 'src="/sanilo.png"')).toBe(2);
		expect(html).toContain('<p><span class="dialogue">&ldquo;Who?');
	});

	it('respects a change of speaker and does not infer a face from competing names', () => {
		const html = formatNarrative('Arya faces Ned.\n\n“Wait,” she says.\n\n“Wait,” Ned repeats softly. “No,” Arya replies.', speakers, { speakerPortrait: portraits });
		expect(html).toContain('<p><span class="dialogue">&ldquo;Wait,&rdquo;</span> she says.');
		expect(count(html, 'src="/api/assets/ned.png"')).toBe(1);
		expect(count(html, 'aria-label="Arya Stark"')).toBe(1);
	});

	it('recognizes a leading action beat and a shortened name between quotes', () => {
		const text = 'Ned went very still. “Why?”\n\n“Wait,” Ned said softly. “Look.” “There.”';
		expect(count(formatNarrative(text, speakers, { speakerPortrait: portraits }), 'src="/api/assets/ned.png"')).toBe(4);
	});

	it('does not attach an onlooker to an unknown reply or a new line', () => {
		const text = 'Someone watched Ned. “Wait.”\n\n“Wait,” Ned said.\n“No.”';
		expect(count(formatNarrative(text, speakers, { speakerPortrait: portraits }), 'src="/api/assets/ned.png"')).toBe(1);
	});

	it('starts again in the next passage', () => {
		const next = formatNarrative('Ned said, "Winter is coming."', speakers, { speakerPortrait: portraits });
		expect(count(next, 'src="/api/assets/ned.png"')).toBe(1);
	});

	it('adds nothing without a lookup', () => {
		expect(formatNarrative(passage, speakers)).not.toContain('speaker-portrait');
		expect(formatNarrative(passage, speakers, {})).toBe(formatNarrative(passage, speakers));
	});

	it('escapes the portrait address and the name', () => {
		const html = formatNarrative('Ned Wolf said, "Hold."', ['Ned & <Wolf>'], { speakerPortrait: () => '/p.png?a=1&b="><script>' });

		expect(html).toContain('src="/p.png?a=1&amp;b=&quot;&gt;&lt;script&gt;"');
		expect(html).toContain('alt="Ned &amp; &lt;Wolf&gt;"');
		expect(html).not.toContain('<script>');
	});

	it('asks for each speaker once per passage however many lines they have', () => {
		const asked: string[] = [];
		formatNarrative(passage, speakers, { speakerPortrait: (speaker) => { asked.push(speaker); return null; } });
		expect(asked).toEqual(['Ned Stark', 'Arya Stark']);
	});

	it('takes a whole character for an initial when the name starts outside the basic plane', () => {
		// U+1D510 and U+10428 are each two UTF-16 units; half of one is not a character.
		const html = formatNarrative('\u{1D510}ira \u{10428}enn said, "Hold."', ['\u{1D510}ira \u{10428}enn'], { speakerPortrait: () => null });
		expect(html).toContain('<span class="speaker-initials" aria-hidden="true">\u{1D510}\u{10400}</span>');
		expect(html).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	});
});