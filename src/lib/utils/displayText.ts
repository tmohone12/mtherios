/**
 * Imported character text often stores line breaks as the literal two characters "\n" (or "\r\n").
 * This turns those escapes, and real CR or CRLF breaks, into plain LF line breaks for display.
 */
export function displayText(value: unknown): string {
	if (typeof value !== 'string') return '';
	return value.replace(/\\r\\n|\\n|\\r/g, '\n').replace(/\r\n?/g, '\n');
}
