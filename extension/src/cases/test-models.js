// One list serves the editor, published geometry downloads and deep links.
// Imported user models and custom materials are independent of these presets.
import {STLLoader} from '../../vendor/three/STLLoader.js';
import {YEOH_PRESETS} from '../materials/material-catalog.js';

export const tests=Object.freeze({
  'linear-test':{button:'quick-bellows',key:'bellows',download:'Sigma-Linear-Test.zip'},
  'bending-test':{button:'quick-bending',key:'bending',download:'Sigma-Bending-Test.zip'}
});

export function testForPreview(key){
  const entry=Object.keys(tests).find(id=>tests[id].key===key);
  if(!entry)throw Error('Unknown actuator test.');
  return entry;
}

export function testFromHash(hash){
  const key=new URLSearchParams(hash.replace(/^#/,'')).get('demo');
  return Object.hasOwn(tests,key)?key:null;
}
const files=new Map();
async function fetchTestFile(id,name){
  if(!Object.hasOwn(tests,id)||!/^[-\w.]+$/.test(name)||name.startsWith('.'))throw Error('Unknown test file.');
  const url=new URL('../../demos/'+id+'/'+name,import.meta.url);
  if(files.has(url.href))return files.get(url.href);
  const response=await fetch(url);
  if(!response.ok)throw Error('Unable to load '+name);
  const bytes=new Uint8Array(await response.arrayBuffer());
  files.set(url.href,bytes);
  return bytes;
}
async function setup(id){
  const bytes=await fetchTestFile(id,'setup.json');
  const meta=JSON.parse(new TextDecoder().decode(bytes));
  if(meta.id!==id||meta.defaults.profile!==id||meta.stlUnits!=='mm')throw Error('Unexpected test definition.');
  for(const layer of meta.layers){
    const p=YEOH_PRESETS[layer.materialKey],q=layer.materialParameters;
    if(!p||p.bulk!==q.bulk||p.density!==q.density||JSON.stringify(p.coefficients)!==JSON.stringify(q.coefficients))
      throw Error('Material parameters have changed for '+layer.file+'.');
  }
  return meta;
}
export async function loadTest(id){
  const meta=await setup(id);
  const layers=await Promise.all(meta.layers.map(async({file,materialKey})=>{
    const bytes=await fetchTestFile(id,file);
    const geom=new STLLoader().parse(bytes.slice().buffer);
    geom.scale(.001,.001,.001);
    return {name:file,materialKey,geometry:geom};
  }));
  return {...meta,layers};
}
export async function testFiles(id){
  const meta=await setup(id);
  const names=[...meta.layers.map(l=>l.file),'setup.json','README.md',meta.reference.data];
  return Promise.all(names.map(async name=>({name,bytes:await fetchTestFile(id,name)})));
}
