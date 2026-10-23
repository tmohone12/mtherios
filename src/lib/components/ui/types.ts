import type { X } from 'lucide-svelte';

/** Any Lucide icon component; they all share IconProps (size, class, strokeWidth…). */
export type IconComponent = typeof X;

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';
export type DotState = 'ok' | 'warn' | 'error';
