/**
 * Quiet Ink shared components. Tokens only, no app stores, never role=group, 12px text floor.
 * Import from '$lib/components/ui'.
 */
export { default as AppearanceSync } from './AppearanceSync.svelte';
export { default as Avatar } from './Avatar.svelte';
export { default as Brand } from './Brand.svelte';
export { default as Button } from './Button.svelte';
export { default as CodeBlock, formatCode } from './CodeBlock.svelte';
export { default as ConfirmButton } from './ConfirmButton.svelte';
export { default as ConfirmDialog } from './ConfirmDialog.svelte';
export { default as ConfirmMenuItem } from './ConfirmMenuItem.svelte';
export { default as Disclosure } from './Disclosure.svelte';
export { default as EmptyState } from './EmptyState.svelte';
export { default as Field } from './Field.svelte';
export { default as IconButton } from './IconButton.svelte';
export { default as Menu, type MenuTriggerProps } from './Menu.svelte';
export { default as MenuItem } from './MenuItem.svelte';
export { default as MenuLabel } from './MenuLabel.svelte';
export { default as MenuSeparator } from './MenuSeparator.svelte';
export { default as Meter, meterTone } from './Meter.svelte';
export { default as NavItem } from './NavItem.svelte';
export { default as Notice } from './Notice.svelte';
export { default as PageHeader } from './PageHeader.svelte';
export { default as Pill } from './Pill.svelte';
export { default as ReviewPanel } from './ReviewPanel.svelte';
export { default as SearchInput } from './SearchInput.svelte';
export { default as Section } from './Section.svelte';
export { default as Segmented } from './Segmented.svelte';
export { default as Sheet } from './Sheet.svelte';
export { default as Splash } from './Splash.svelte';
export { default as StatRow } from './StatRow.svelte';
export { default as StatusDot } from './StatusDot.svelte';
export { default as Switch } from './Switch.svelte';
export { default as TabBar } from './TabBar.svelte';
export { default as Tabs, tabElementId, type TabItem } from './Tabs.svelte';

export { applyAppearance, browserAppearanceTarget, normalizeReaderSize, resolveTheme, THEME_STORAGE_KEY, type ReaderSize, type ResolvedTheme } from './appearance';
export { autoGrow, computePlacement, dismissable, focusableWithin, focusTrap, lockScroll, place, portal, sentinel, type Placement } from './actions';
export { media } from './media.svelte';
export { getMenuContext, type MenuApi } from './menuContext';
export { isTabNavigationKey, nextTabId, nextTabIndex, rovingTabId } from './tabsKeyboard';
export type { DotState, IconComponent, Tone } from './types';
