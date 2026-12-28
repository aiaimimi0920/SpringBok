import { exactSba as exact, requireSba as requireValue, canonicalSba } from './sba-control.mjs';
import { connectionId } from './connections-contract.mjs';
import { validateSuite, suiteConfiguration, workflowTarget, githubScope } from './deployment-suite.mjs';
import { validateEmailTarget, emailTarget } from './deployment-email-targets.mjs';
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const key = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) && !['__proto__','prototype','constructor'].includes(value);
const path = value => requireValue(Array.isArray(value) && value.length > 0 && value.length <= 6 && value.every(key));
const safeMetadataSuffix = keyName => {
  const words = keyName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split('_').filter(Boolean);
  return words.length >= 2 && ['endpoint', 'ttl', 'lifetime', 'policy', 'algorithm', 'alg'].includes(words.at(-1));
};
function publicValue(value, depth=0) {
  requireValue(depth <= 8);
  if (Array.isArray(value)) { requireValue(value.length <= 100); value.forEach(v=>publicValue(v,depth+1)); }
  else if (object(value)) for(const [k,v] of Object.entries(value)) {
    requireValue(key(k) && (!/token|password|secret|credential|privatekey|apikey|accesskey|authorization|connectionstring/i.test(k.replaceAll('_','')) || safeMetadataSuffix(k) || (k === 'secretNames' && Array.isArray(v) && v.every(x=>typeof x==='string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(x)))));
    publicValue(v,depth+1);
  }
  else requireValue(value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= 8192 && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)));
}
export function deploymentDeclaration(value) {
  const automatic=value?.schemaVersion===2;
  exact(value,['schemaVersion','target','accountPath','defaults','fields','resources','targets',...(automatic?['accountMode','accounts']:[]),...(Object.hasOwn(value,'administrator')?['administrator']:[]),...(Object.hasOwn(value,'github')?['github']:[]),...(Object.hasOwn(value,'applicationSecrets')?['applicationSecrets']:[])]);
  requireValue([1,2].includes(value.schemaVersion) && ['cloudflare-workers','cloudflare-suite'].includes(value.target) && object(value.defaults));publicValue(value.defaults);
  if(automatic){
    requireValue(['single','multiple'].includes(value.accountMode)&&Array.isArray(value.accounts)&&value.accounts.length>0&&value.accounts.length<=12);
    requireValue(value.accountMode!=='single'||value.accounts.length===1);
    for(const account of value.accounts){exact(account,['key','label','path','secret']);requireValue(key(account.key)&&/^[A-Z][A-Z0-9_]{1,63}$/.test(account.secret));label(account.label);path(account.path);}
    requireValue(value.accounts[0].key==='runtime'&&canonicalSba(value.accounts[0].path)===canonicalSba(value.accountPath));
    requireValue(new Set(value.accounts.map(a=>a.key)).size===value.accounts.length&&new Set(value.accounts.map(a=>a.secret)).size===value.accounts.length);
  }
  requireValue(Array.isArray(value.fields) && value.fields.length <= 32 && Array.isArray(value.resources) && value.resources.length <= 12);
  const paths=automatic?value.accounts.map(a=>a.path):[value.accountPath];
  if(value.administrator){requireValue(automatic);exact(value.administrator,['emailPath','secret']);path(value.administrator.emailPath);paths.push(value.administrator.emailPath);requireValue(/^[A-Z][A-Z0-9_]{1,63}$/.test(value.administrator.secret)&&!value.accounts.some(a=>a.secret===value.administrator.secret));}
  const accountKey=k=>requireValue(value.accounts.some(a=>a.key===k));
  for(const field of value.fields){exact(field,['path','label','type','required',...(automatic?['template']:[])]);requireValue(['text','json'].includes(field.type)&&typeof field.required==='boolean');label(field.label);paths.push(field.path);if(automatic)requireValue(field.template===null||field.type==='text'&&validTemplate(field.template,value.accounts));}
  for(const resource of value.resources){exact(resource,['key','label','kind','idPath','namePath',...(automatic?['account','nativeAccount','nameTemplate']:[])]);requireValue(key(resource.key)&&['d1','kv','r2'].includes(resource.kind));label(resource.label);paths.push(resource.idPath);if(resource.namePath!==null)paths.push(resource.namePath);if(automatic){accountKey(resource.account);if(resource.nativeAccount!==null)accountKey(resource.nativeAccount);requireValue(validTemplate(resource.nameTemplate,value.accounts)&&resource.nameTemplate.includes('{instance}'));}}
  requireValue(new Set(value.resources.map(r=>r.key)).size===value.resources.length);
  requireValue(Array.isArray(value.targets)&&value.targets.length>0&&value.targets.length<=8);
  for(const target of value.targets){
    exact(target,['kind','path',...(automatic?['account']:[]),...(target.kind==='email-routing'?['workerPath']:[])]);path(target.path);
    if(target.kind==='email-routing')validateEmailTarget(target,value,path);
    else requireValue((['worker','domain'].includes(target.kind)||value.target==='cloudflare-suite'&&['pages','github-actions'].includes(target.kind))&&
      (value.fields.some(f=>f.type==='text'&&f.required&&f.path.join('.')===target.path.join('.'))||optionalDomain(value,target)));
    if(automatic){if(target.kind==='github-actions')requireValue(target.account===null);else accountKey(target.account);}
  }
  validateSuite(value,path);
  if(Object.hasOwn(value,'applicationSecrets'))requireValue(automatic&&Array.isArray(value.applicationSecrets)&&value.applicationSecrets.length>0&&value.applicationSecrets.length<=20&&value.applicationSecrets.every(name=>typeof name==='string'&&/^[A-Z][A-Z0-9_]{1,63}$/.test(name)));
  if(value.github)paths.push(value.github.repositoryPath);
  const secrets=deploymentSecrets(value);requireValue(secrets.length<=20&&new Set(secrets).size===secrets.length);
  requireValue(new Set(value.targets.map(t=>t.path.join('.'))).size===value.targets.length);
  paths.forEach(path);const names=paths.map(p=>p.join('.'));
  requireValue(names.every((n,i)=>names.every((m,j)=>i===j || (n!==m&&!n.startsWith(m+'.')&&!m.startsWith(n+'.')))));
  requireValue(new TextEncoder().encode(canonicalSba(value)).length<=32768);return structuredClone(value);
}
function validTemplate(value,accounts){return typeof value==='string'&&value.length>0&&value.length<=256&&!/[\x00-\x1f]/.test(value)&&!value.replaceAll('{instance}','').replace(/\{subdomain:([A-Za-z][A-Za-z0-9_]*)\}/g,(all,key)=>accounts.some(a=>a.key===key)?'':all).match(/[{}]/);}
export const deploymentValue=(root,parts)=>parts.reduce((v,k)=>v?.[k],root);
export function optionalDomain(d,target){
  return d.schemaVersion===2 && d.accountMode==='single' && d.target==='cloudflare-workers' && target.kind==='domain' &&
    deploymentValue(d.defaults,target.path)==='' && d.fields.some(f=>f.path.join('.')===target.path.join('.')&&f.type==='text'&&f.required===false&&f.template===null);
}
export function deploymentSecrets(declaration){return declaration.schemaVersion===2?[...declaration.accounts.map(a=>a.secret),...(declaration.administrator?[declaration.administrator.secret]:[]),...(declaration.github?[declaration.github.secret]:[]),...(declaration.applicationSecrets??[])]:['CLOUDFLARE_API_TOKEN'];}
export function deploymentTemplate(template,environment,facts={}){return template.replaceAll('{instance}',environment).replace(/\{subdomain:([A-Za-z][A-Za-z0-9_]*)\}/g,(_,key)=>{const value=facts[key]?.subdomain;requireValue(typeof value==='string'&&/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value));return value;});}
function label(value){requireValue(typeof value==='string'&&value.trim().length>0&&value.length<=100&&!/[\x00-\x1f]/.test(value));}
export function connectionReference(value) {exact(value,['id','revision']);connectionId(value.id);requireValue(Number.isSafeInteger(value.revision)&&value.revision>0);return value;}
export function deploymentInput(input) {
  const keys=input.action==='application'?['action','github','sourceSha']:['action','github','sourceSha','cloudflare','environment','values','resources'];
  if(Object.hasOwn(input,'repository'))keys.push('repository');
  if(input.action==='preview'&&Object.hasOwn(input,'accounts'))keys.push('accounts');
  if(input.action==='preview'&&Object.hasOwn(input,'applicationSecrets')){keys.push('applicationSecrets');connectionReference(input.applicationSecrets);}
  if(input.action==='preview'&&Object.hasOwn(input,'rotateApplicationSecrets')){requireValue(Object.hasOwn(input,'instance')&&Object.hasOwn(input,'applicationSecrets')&&input.rotateApplicationSecrets===true);keys.push('rotateApplicationSecrets');}
  if(input.action==='preview'&&Object.hasOwn(input,'administrator')){keys.push('administrator');exact(input.administrator,['profile',...(Object.hasOwn(input.administrator,'override')?['override']:[])]);connectionReference(input.administrator.profile);if(input.administrator.override)connectionReference(input.administrator.override);}
  if(input.action==='preview'&&Object.hasOwn(input,'domains')){keys.push('domains');requireValue(object(input.domains)&&Object.keys(input.domains).length<=8);for(const row of Object.values(input.domains)){exact(row,['resource','subdomain']);connectionReference(row.resource);requireValue(typeof row.subdomain==='string'&&/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(row.subdomain));}}
  if(input.action==='preview'&&Object.hasOwn(input,'instance')){keys.push('instance');exact(input.instance,['id','previousTaskId']);for(const value of Object.values(input.instance))requireValue(typeof value==='string'&&/^dc-[a-f0-9]{32}$/.test(value));}
  if(input.action==='preview'&&Object.hasOwn(input,'domainMigration')){
    keys.push('domainMigration');
    requireValue(input.domainMigration===true && input.instance && input.domains && Object.keys(input.domains).length &&
      object(input.values) && !Object.keys(input.values).length && !input.administrator && !input.applicationSecrets && !input.rotateApplicationSecrets);
  }
  exact(input,keys);
  requireValue(['application','preview'].includes(input.action));connectionReference(input.github);requireValue(typeof input.sourceSha==='string'&&/^[a-f0-9]{40}$/.test(input.sourceSha));
  if(Object.hasOwn(input,'repository'))requireValue(typeof input.repository==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(input.repository));
  if(input.action==='preview'){connectionReference(input.cloudflare);requireValue(typeof input.environment==='string'&&/^[a-z][a-z0-9-]{1,62}$/.test(input.environment)&&object(input.values)&&object(input.resources));if(input.accounts){requireValue(object(input.accounts));Object.values(input.accounts).forEach(connectionReference);}}
  return input;
}
export function setDeploymentValue(root, parts, value){let current=root;for(const part of parts.slice(0,-1)){if(!Object.hasOwn(current,part))current[part]={};requireValue(object(current[part]));current=current[part];}current[parts.at(-1)]=value;}
const set=setDeploymentValue;
export function automaticConfiguration(declaration,values,resources,accounts,environment,facts={}){
  const d=deploymentDeclaration(declaration),configuration=structuredClone(d.defaults);requireValue(d.schemaVersion===2);
  requireValue(Object.keys(values).every(k=>d.fields.some(f=>f.path.join('.')===k)));exact(resources,d.resources.map(r=>r.key));exact(accounts,d.accounts.map(a=>a.key));
  for(const account of d.accounts){requireValue(/^[a-f0-9]{32}$/.test(accounts[account.key].accountId));set(configuration,account.path,accounts[account.key].accountId);}
  for(const field of d.fields){const name=field.path.join('.'),value=Object.hasOwn(values,name)?values[name]:field.template===null?deploymentValue(configuration,field.path):deploymentTemplate(field.template,environment,facts);if(field.type==='text')requireValue(typeof value==='string'&&(!field.required||!!value.trim()));else requireValue(value!==undefined&&(!field.required||value!==null));publicValue(value);set(configuration,field.path,value);}
  for(const field of d.resources){const row=resources[field.key];requireValue(row.kind===field.kind&&row.accountId===accounts[field.account].accountId);if(field.nativeAccount!==null)requireValue(row.accountId===accounts[field.nativeAccount].accountId);set(configuration,field.idPath,row.remoteId);if(field.namePath)set(configuration,field.namePath,row.name);}
  suiteConfiguration(d,configuration,facts.github?.repository,deploymentValue,set,environment);
  publicValue(configuration);deploymentTargets(d,configuration);requireValue(new TextEncoder().encode(canonicalSba(configuration)).length<=32768);return configuration;
}
export function deploymentConfiguration(declaration, values, resources, accountId) {
  const d=deploymentDeclaration(declaration), configuration=structuredClone(d.defaults);
  requireValue(/^[a-f0-9]{32}$/.test(accountId));exact(values,d.fields.map(f=>f.path.join('.')));exact(resources,d.resources.map(r=>r.key));
  set(configuration,d.accountPath,accountId);
  for(const field of d.fields){const value=values[field.path.join('.')];if(field.type==='text')requireValue(typeof value==='string'&&(!field.required||!!value.trim()));else requireValue(!field.required||value!==null);publicValue(value);set(configuration,field.path,value);}
  for(const field of d.resources){const row=resources[field.key];requireValue(row&&row.kind===field.kind&&row.accountId===accountId);set(configuration,field.idPath,row.remoteId);if(field.namePath)set(configuration,field.namePath,row.name);}
  publicValue(configuration);deploymentTargets(d,configuration);requireValue(new TextEncoder().encode(canonicalSba(configuration)).length<=32768);return configuration;
}
export function deploymentTargets(declaration,configuration){const targets=declaration.targets.flatMap(target=>{
  if(target.kind==='email-routing')return emailTarget(target,declaration,configuration);
  const value=deploymentValue(configuration,target.path);requireValue(typeof value==='string');
  if(value===''&&optionalDomain(declaration,target))return [];
  if(['worker','pages'].includes(target.kind))requireValue(/^[a-z][a-z0-9-]{1,62}$/.test(value));
  else if(target.kind==='github-actions')requireValue(workflowTarget(value));
  else{const url=new URL(value);requireValue(url.protocol==='https:'&&url.origin===value&&!url.username&&!url.password&&!url.port&&(declaration.schemaVersion===2||!url.hostname.endsWith('.workers.dev')));}
  const accountId=target.kind==='github-actions'?githubScope(deploymentValue(configuration,declaration.github.repositoryPath)):declaration.schemaVersion===2?deploymentValue(configuration,declaration.accounts.find(a=>a.key===target.account).path):null;
  return {kind:target.kind,value,...(accountId?{accountId}:{})};
});requireValue(new Set(targets.map(row=>`${row.accountId}/${row.kind}/${row.value}`)).size===targets.length);return targets;}

// Account bindings and target-only domains (e.g. GitHub) must be checked and claimed together.
export function deploymentAccountIds(plan, primary) {
  if (!plan.accounts) return [primary];
  const targets = deploymentTargets(plan.application.declaration, plan.configuration);
  return [...new Set([...Object.values(plan.accounts), ...targets].map(row => row.accountId))].sort();
}
