export const repositoryUrl = 'https://github.com/tmohone12/mtherios';
export type RepoState = 'current' | 'available' | 'different' | 'ahead' | 'unknown' | 'private' | 'unavailable';
export interface RepositoryUpdate {
	state: RepoState;
	branch: string;
	installed: string | null;
	latest: string | null;
	checkedAt: number;
	modified: boolean;
}
