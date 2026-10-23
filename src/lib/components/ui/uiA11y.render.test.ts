import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import { Ellipsis, LibraryBig } from 'lucide-svelte';
import ConfirmDialog from './ConfirmDialog.svelte';
import TabBar from './TabBar.svelte';
import type { IconComponent } from './types';

// Server render of the first paint: attributes that screen readers depend on.
describe('ui accessibility attributes', () => {
	it('describes an alertdialog by its message', () => {
		const { body } = render(ConfirmDialog, {
			props: { open: true, title: 'Delete this message?', body: 'TRANSCRIPT_WARNING', confirmLabel: 'Delete message', onConfirm: () => {}, onCancel: () => {} },
		});
		expect(body).toContain('role="alertdialog"');
		const describedBy = /aria-describedby="([^"]+)"/.exec(body)?.[1];
		expect(describedBy).toBeTruthy();
		expect(body).toMatch(new RegExp(`id="${describedBy}"[^>]*>TRANSCRIPT_WARNING<`));
	});

	it('announces a tab bar item that opens a menu as a menu button with its state', () => {
		const items = [
			{ id: 'library', label: 'Library', icon: LibraryBig as IconComponent, active: true, onclick: () => {} },
			{ id: 'more', label: 'More', icon: Ellipsis as IconComponent, active: false, menu: { expanded: false }, onclick: () => {} },
		];
		const { body } = render(TabBar, { props: { label: 'Main', items } });
		const more = body.slice(body.lastIndexOf('<button', body.indexOf('>More<')), body.indexOf('>More<'));
		expect(more).toContain('aria-haspopup="menu"');
		expect(more).toContain('aria-expanded="false"');
		const library = body.slice(body.indexOf('<button'), body.indexOf('>Library<'));
		expect(library).not.toContain('aria-haspopup');
	});
});
