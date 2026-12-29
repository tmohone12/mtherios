import { describe, expect, it } from 'vitest';
import { parseNarrationSceneAnchor } from './patchValidator';
import { narrationHasSceneHeader } from './sceneHeader';

const veilHeader = "[ 🕰️ 09:50 | 🗓️ Day Eighth Moon 11, 301 AC | 📍 The Crownlands — King's Landing, the Outer Yard | [Weather] Grey overcast ]";

describe('scene headers', () => {
	it('reads unlabelled headers by content instead of field position', () => {
		expect(parseNarrationSceneAnchor('[Day 3 | 09:42 | Harbor]\nThe ferry docks.')).toEqual({ currentWorldTime: 'Day 3 | 09:42', location: 'Harbor' });
		// An ordinal date keeps its day number (it was cut to "Day of the Fourth Moon" before).
		expect(parseNarrationSceneAnchor('[ 🕰️ 09:15 | 🗓️ 23rd Day of the Fourth Moon, 299 AC | 📍 Meereen ]\nDawn.')?.currentWorldTime).toBe('Day 23rd Day of the Fourth Moon, 299 AC | 09:15');
		expect(parseNarrationSceneAnchor(`${veilHeader}\nThe yard is busy.`)).toEqual({
			currentWorldTime: 'Day Eighth Moon 11, 301 AC | 09:50', location: "The Crownlands — King's Landing, the Outer Yard" });
	});

	it('detects a missing header', () => {
		expect(narrationHasSceneHeader('"Come, little dove. Step closer with me."')).toBe(false);
		expect(narrationHasSceneHeader(`${veilHeader}\nPassage.`)).toBe(true);
	});
});
