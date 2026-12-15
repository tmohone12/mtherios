import { getTableColumns } from 'drizzle-orm';
import { memoryNodes } from './schema';

/** PostgreSQL scores vectors. The transcript, graph and prompt need only the underlying evidence. */
export function recallColumns() {
	const { embedding: _vector, ...columns } = getTableColumns(memoryNodes);
	return columns;
}
