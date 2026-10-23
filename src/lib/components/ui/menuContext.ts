import { getContext, setContext } from 'svelte';

/** What a ui/Menu offers the items rendered inside it. */
export interface MenuApi {
	/** Closes the menu and returns focus to its trigger. */
	close(): void;
	/** True while the menu renders as a phone bottom sheet. */
	readonly sheet: boolean;
}

const KEY = Symbol('ui-menu');

export function setMenuContext(api: MenuApi): void {
	setContext(KEY, api);
}

/** Null when an item is rendered outside a Menu (it then simply runs onselect). */
export function getMenuContext(): MenuApi | null {
	return getContext<MenuApi | undefined>(KEY) ?? null;
}
