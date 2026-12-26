import {beforeEach,describe,expect,it,vi} from 'vitest';
import {extensionDefinition,extensionValues} from './canonicalExtensions';
import {restoreCanonicalType} from './canonicalTypes';
import {defaultCanonicalType} from '$lib/contracts/canonicalTypes';
import {folderExportSchema} from '$lib/contracts/contentFolders';
const mocks=vi.hoisted(()=>({getDb:vi.fn()}));
vi.mock('$lib/server/db/client',()=>({getDb:mocks.getDb}));
beforeEach(()=>vi.clearAllMocks());
const definition={...defaultCanonicalType('characters'),fields:{stats:{kind:'object' as const,required:true,fields:{hp:{kind:'number' as const,required:true},armor:{kind:'number' as const}}}},defaults:{stats:{hp:10,armor:2}}};
describe('Phase 2 completion boundaries',()=>{
  it('fills only missing nested defaults and retains authored values',()=>{expect(extensionValues(definition,{contentFields:{stats:{hp:18}}},true)).toEqual({stats:{hp:18,armor:2}});});
  it('rejects invalid existing data rather than replacing it with defaults',()=>{expect(()=>extensionValues(definition,{contentFields:{stats:{hp:'bad'}}},true)).toThrow();expect(()=>extensionValues(definition,{contentFields:null})).toThrow();});
  it('bounds schemas and rejects undeclared fields, identity references and malformed defaults',()=>{
    expect(()=>extensionDefinition({...definition,defaults:{stats:{hp:'bad'}}})).toThrow();
    expect(()=>extensionDefinition({fields:{target:{kind:'reference'}}})).toThrow();
    expect(()=>extensionValues(definition,{contentFields:{story_id:'another'}})).toThrow();
  });
  it('reports a required-field migration conflict through restore preview without writing',async()=>{
    const execute=vi.fn().mockResolvedValueOnce([{id:'p'}]).mockResolvedValueOnce([]).mockResolvedValueOnce([{definition}]).mockResolvedValueOnce([{id:'c',name:'NPC',server_version:1,metadata:{}}]).mockResolvedValueOnce([{total:0,inherited:0,pinned:0,partial:0,estimated_chars:0}]);mocks.getDb.mockReturnValue({transaction:(fn:(tx:{execute:typeof execute})=>unknown)=>fn({execute})});
    const result=await restoreCanonicalType({projectId:'p',kind:'characters',targetRevision:1,expectedRevision:0},true);expect(result).toMatchObject({compatible:false,migrationCount:0,conflicts:[{id:'c',name:'NPC'}]});expect(execute).toHaveBeenCalledTimes(5);
  });
  it('requires a fresh reviewed schema migration token through restore before any write',async()=>{
    const execute=vi.fn().mockResolvedValueOnce([{id:'p'}]).mockResolvedValueOnce([]).mockResolvedValueOnce([{definition}]).mockResolvedValueOnce([{id:'c',name:'NPC',story_id:'g',server_version:2,metadata:{contentFields:{stats:{hp:18}}}}]);mocks.getDb.mockReturnValue({transaction:(fn:(tx:{execute:typeof execute})=>unknown)=>fn({execute})});
    await expect(restoreCanonicalType({projectId:'p',kind:'characters',targetRevision:1,expectedRevision:0,migrateDefaults:true,confirmed:true,expectedSnapshot:'a'.repeat(64)})).rejects.toMatchObject({code:'REVISION_CONFLICT'});expect(execute).toHaveBeenCalledTimes(4);
  });
  it('accepts bounded portable receipts without caller-authored archive revisions',()=>{
    const folder={gameId:null,path:'Rules',archived:true,recovery:{folders:['Rules/Core'],items:['doc'],canonical:[]}};expect(folderExportSchema.safeParse(folder).success).toBe(true);expect(folderExportSchema.safeParse({...folder,recovery:{...folder.recovery,expectedRevision:1}}).success).toBe(false);
  });
});
