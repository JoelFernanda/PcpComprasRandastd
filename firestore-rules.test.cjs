'use strict';
const {after, before, beforeEach, test} = require('node:test');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {assertFails, assertSucceeds, initializeTestEnvironment} = require('@firebase/rules-unit-testing');
const {collection, deleteDoc, doc, getDoc, getDocs, runTransaction, serverTimestamp, setDoc, updateDoc, writeBatch} = require('firebase/firestore');

// Projeto demo e Firestore Emulator apenas: sem credenciais/configuração do Firebase real.
const PROJECT_ID = 'demo-pcp-compras-randstad';
const RULES_PATH = join(__dirname, 'firestore.rules');
const WRITER_SCHEMA = join(__dirname, 'tests/pcp-payload-schema.js');
const WRITER_MODULE = join(__dirname, 'tests/firestore-write-repository.js');
const ADMIN = 'synthetic-admin';
const RECEBIMENTO = 'synthetic-recebimento';
const INACTIVE = 'synthetic-inactive';
const COMPRAS = 'synthetic-compras';
const DIRETORIA = 'synthetic-diretoria';
const ID = 'd_00000000000000000000000000000001';
let env;
const anon = () => env.unauthenticatedContext().firestore();
const signed = uid => env.authenticatedContext(uid).firestore();
function item(payload, uid = RECEBIMENTO, overrides = {}) {
  return {payload, ordem: 0, version: 1, schemaVersion: 1, updatedBy: uid, updatedAt: serverTimestamp(), ...overrides};
}
const validOrder = () => ({num:'PO-1', cliente:'CLIENTE', status:'Pendente'});
const BUSINESS_COLLECTIONS = ['importacoes','pedidos','recebimentos','fornecedores','produtos','sla_fornecedor_produto','notificacoes','pagamentos_status','vencimentos_custom','importacao_linhas','pedido_linhas','recebimento_linhas'];
const ROLE_UIDS = [['admin',ADMIN],['recebimento',RECEBIMENTO],['compras',COMPRAS],['diretoria',DIRETORIA]];
const PURCHASE_WRITE = new Set(['pedidos','pedido_linhas','recebimentos','recebimento_linhas','fornecedores','produtos','sla_fornecedor_produto']);
const FINANCE_WRITE = new Set(['pagamentos_status','vencimentos_custom']);
const PROTECTED_DELETE = new Set(['importacoes','pedidos','recebimentos','importacao_linhas','pedido_linhas','recebimento_linhas']);
const ROW_PARENTS = {importacao_linhas:'d_00000000000000000000000000000081',pedido_linhas:'d_00000000000000000000000000000082',recebimento_linhas:'d_00000000000000000000000000000083'};
function writeAllowed(role, collectionName) {
  if (role === 'admin' || role === 'recebimento') return true;
  if (role === 'compras') return PURCHASE_WRITE.has(collectionName);
  if (role === 'diretoria') return FINANCE_WRITE.has(collectionName);
  return false;
}
function validPayloadFor(collectionName) {
  const rowParent = ROW_PARENTS[collectionName];
  const values = {
    importacoes:{mes:'2026-12',data:'2026-12-01'},
    pedidos:{num:'PO-MATRIX',cliente:'CLIENTE',status:'Pendente'},
    recebimentos:{nf:'NF-MATRIX',fornecedor:'Fornecedor',numPedido:'PO-MATRIX',vencimento1:'2026-12-30',dataEmissao:'2026-12-01'},
    fornecedores:{nome:'Fornecedor',cnpj:'00000000000000'},
    produtos:{cliente:'C',codigo:'SKU-M',descricao:'Produto'},
    sla_fornecedor_produto:{fornecedor:'Fornecedor',codigo:'SKU-M'},
    notificacoes:{id:'N-M',tipo:'info',titulo:'Teste',mensagem:'Sintético'},
    pagamentos_status:{key:`${ID}_p1`,value:true},
    vencimentos_custom:{key:`${ID}_p1`,value:'2026-12-30'},
    importacao_linhas:{parentId:rowParent,cliente:'C',codigo:'SKU-M',descricao:'Linha',saldo:1,saidas:0},
    pedido_linhas:{parentId:rowParent,codigo:'SKU-M',descricao:'Linha',qtdPedida:1,qtdEntregue:0},
    recebimento_linhas:{parentId:rowParent,codigo:'SKU-M',qtd:1,vUnit:1,vTotal:1,pIcms:0,vIcms:0,pIpi:0,vIpi:0}
  };
  return values[collectionName];
}
function matrixDocId(n) { return `d_${String(n).padStart(32,'0')}`; }
async function seedMatrixParents() {
  await env.withSecurityRulesDisabled(async ctx => {
    for (const [child,parent] of Object.entries(ROW_PARENTS)) {
      const parentCollection = child === 'importacao_linhas' ? 'importacoes' : child === 'pedido_linhas' ? 'pedidos' : 'recebimentos';
      await setDoc(doc(ctx.firestore(),`dados_negocio/${parentCollection}/items/${parent}`),{payload:{seed:'fixture'},version:1});
    }
  });
}

async function seedProfiles() {
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'perfis', ADMIN), {nome: 'Gestor sintético', email: 'admin@example.test', perfil: 'admin', ativo: true});
    await setDoc(doc(db, 'perfis', RECEBIMENTO), {nome: 'Recebimento sintético', email: 'recebimento@example.test', perfil: 'recebimento', ativo: true});
    await setDoc(doc(db, 'perfis', INACTIVE), {nome: 'Inativo sintético', email: 'inativo@example.test', perfil: 'recebimento', ativo: false});
    await setDoc(doc(db, 'perfis', COMPRAS), {nome: 'Compras sintético', email: 'compras@example.test', perfil: 'compras', ativo: true});
    await setDoc(doc(db, 'perfis', DIRETORIA), {nome: 'Diretoria sintética', email: 'diretoria@example.test', perfil: 'diretoria', ativo: true});
  });
}

function createCompatWriter(db, uid) {
  const sandbox = {Object, Array, Number, String, JSON, Math, Promise, Error, encodeURIComponent, unescape};
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(WRITER_SCHEMA, 'utf8') + '\n' + readFileSync(WRITER_MODULE, 'utf8'), sandbox);
  function wrapDoc(ref) {
    return {_ref: ref, collection: name => wrapCollection(collection(ref, name))};
  }
  function wrapCollection(ref) { return {doc: id => wrapDoc(doc(ref, id))}; }
  const compat = {
    collection: name => wrapCollection(collection(db, name)),
    runTransaction: fn => runTransaction(db, tx => fn({
      get: wrapped => tx.get(wrapped._ref).then(snap => ({exists: snap.exists(), data: () => snap.data()})),
      set: (wrapped, value) => { tx.set(wrapped._ref, {...value, payload: JSON.parse(JSON.stringify(value.payload))}); },
      delete: wrapped => { tx.delete(wrapped._ref); }
    }))
  };
  const auth = {podeAcessarDados: () => true, usuario: () => ({uid})};
  return sandbox.PCPFirestoreWriteRepository.criar(compat, auth, serverTimestamp);
}

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {host: '127.0.0.1', port: 8080, rules: readFileSync(RULES_PATH, 'utf8')}
  });
});
after(async () => { if (env) await env.cleanup(); });
beforeEach(async () => { await env.clearFirestore(); await seedProfiles(); });

test('não autenticado não lê nem grava dados de negócio', async () => {
  const db = anon();
  await assertFails(getDoc(doc(db, `dados_negocio/pedidos/items/${ID}`)));
  await assertFails(setDoc(doc(db, `dados_negocio/pedidos/items/${ID}`), item(validOrder())));
});

test('perfil ativo lê e grava documento no caminho permitido; perfil inativo não', async () => {
  const db = signed(RECEBIMENTO);
  await assertSucceeds(setDoc(doc(db, `dados_negocio/pedidos/items/${ID}`), item(validOrder())));
  await assertSucceeds(getDoc(doc(db, `dados_negocio/pedidos/items/${ID}`)));
  await assertFails(getDoc(doc(signed(INACTIVE), `dados_negocio/pedidos/items/${ID}`)));
  await assertFails(setDoc(doc(signed(INACTIVE), `dados_negocio/pedidos/items/d_00000000000000000000000000000002`), item({num: 'PO-2'}, INACTIVE)));
});

test('perfis preservam Compras em Recebimento e Diretoria em Contas a Pagar', async () => {
  const receiving = signed(RECEBIMENTO), compras = signed(COMPRAS), diretoria = signed(DIRETORIA);
  const orderRef = doc(receiving, `dados_negocio/pedidos/items/${ID}`);
  await assertSucceeds(setDoc(orderRef, item(validOrder())));
  await assertSucceeds(setDoc(doc(compras, `dados_negocio/pedido_linhas/items/d_00000000000000000000000000000002`), item({parentId:ID,codigo:'SKU-1',descricao:'Item',qtdPedida:1,qtdEntregue:0}, COMPRAS)));
  await assertSucceeds(setDoc(doc(compras, `dados_negocio/recebimentos/items/d_00000000000000000000000000000003`), item({nf:'NF-1',fornecedor:'F',numPedido:'PO-1'}, COMPRAS)));
  await assertFails(setDoc(doc(compras, `dados_negocio/pagamentos_status/items/d_00000000000000000000000000000004`), item({key:`${ID}_p1`,value:true}, COMPRAS)));
  await assertSucceeds(getDoc(doc(diretoria, `dados_negocio/pedidos/items/${ID}`)));
  await assertSucceeds(setDoc(doc(diretoria, `dados_negocio/pagamentos_status/items/d_00000000000000000000000000000005`),item({key:`${ID}_p1`,value:true}, DIRETORIA)));
  await assertFails(setDoc(doc(diretoria, `dados_negocio/pedidos/items/d_00000000000000000000000000000006`), item(validOrder(), DIRETORIA)));
  const ref=doc(diretoria,'dados_negocio/recebimentos/items/d_00000000000000000000000000000003');
  await assertSucceeds(updateDoc(ref,{payload:{nf:'NF-1',fornecedor:'F',numPedido:'PO-1',vencimento1:'2026-12-31'},ordem:0,version:2,schemaVersion:1,updatedBy:DIRETORIA,updatedAt:serverTimestamp()}));
  await assertFails(updateDoc(ref,{payload:{nf:'NF-alterada',fornecedor:'F',numPedido:'PO-1',vencimento1:'2026-12-31'},ordem:0,version:3,schemaVersion:1,updatedBy:DIRETORIA,updatedAt:serverTimestamp()}));
});

test('NF completa é gravável e editável por Compras e Diretoria dentro dos campos permitidos', async () => {
 const compras=signed(COMPRAS),diretoria=signed(DIRETORIA), id='d_00000000000000000000000000000041';
 const full={id:'rec-1',pedidoSyncId:ID,numPedido:'PO-1',data:'2026-12-01',dataEmissao:'2026-12-01',nf:'NF-1',fornecedor:'F',responsavel:'R',volume:1,avaria:'Não',valorFrete:0,condicaoPagto:'À Vista',vencimento1:'2026-12-30',intervaloDias:30,prazoDias:0,prazoDescricao:'',valorProdutos:10,valorICMS:0,valorIPI:0,valorNota:10,qtdTotal:1,timestamp:'2026-12-01'};
 const ref=doc(compras,`dados_negocio/recebimentos/items/${id}`);
 await assertSucceeds(setDoc(ref,item(full,COMPRAS)));
 await assertSucceeds(updateDoc(ref,{payload:{...full,responsavel:'R2'},ordem:0,version:2,schemaVersion:1,updatedBy:COMPRAS,updatedAt:serverTimestamp()}));
 const refDir=doc(diretoria,`dados_negocio/recebimentos/items/${id}`);
 await assertSucceeds(updateDoc(refDir,{payload:{...full,responsavel:'R2',vencimento1:'2026-12-31'},ordem:0,version:3,schemaVersion:1,updatedBy:DIRETORIA,updatedAt:serverTimestamp()}));
});

test('Compras altera vencimento apenas em coordenação com a primeira parcela da NF', async () => {
 const compras=signed(COMPRAS), diretoria=signed(DIRETORIA);
 const receipt='d_00000000000000000000000000000701', due='d_00000000000000000000000000000702';
 const rp=`dados_negocio/recebimentos/items/${receipt}`, dp=`dados_negocio/vencimentos_custom/items/${due}`;
 const original={nf:'NF-1',fornecedor:'F',numPedido:'P',vencimento1:'2026-12-15'};
 const ref=doc(compras,rp), dueRef=doc(compras,dp);
 await assertSucceeds(setDoc(ref,item(original,COMPRAS)));
 // Não libera edição isolada, de outra parcela, nem divergente da nota.
 await assertFails(setDoc(dueRef,item({key:`${receipt}_p1`,value:'2026-12-25'},COMPRAS)));
 const invalid=writeBatch(compras);
 invalid.update(ref,{payload:{...original,vencimento1:'2026-12-25'},ordem:0,version:2,schemaVersion:1,updatedBy:COMPRAS,updatedAt:serverTimestamp()});
 invalid.set(dueRef,item({key:`${receipt}_p1`,value:'2026-12-26'},COMPRAS));
 await assertFails(invalid.commit());
 assert.equal((await getDoc(ref)).data().version,1);
 const p2=writeBatch(compras);
 p2.update(ref,{payload:{...original,vencimento1:'2026-12-25'},ordem:0,version:2,schemaVersion:1,updatedBy:COMPRAS,updatedAt:serverTimestamp()});
 p2.set(dueRef,item({key:`${receipt}_p2`,value:'2026-12-25'},COMPRAS));
 await assertFails(p2.commit());
 const batch=writeBatch(compras);
 batch.update(ref,{payload:{...original,vencimento1:'2026-12-25'},ordem:0,version:2,schemaVersion:1,updatedBy:COMPRAS,updatedAt:serverTimestamp()});
 batch.set(dueRef,item({key:`${receipt}_p1`,value:'2026-12-25'},COMPRAS));
 await assertSucceeds(batch.commit());
 assert.equal((await getDoc(ref)).data().payload.vencimento1,'2026-12-25');
 assert.equal((await getDoc(dueRef)).data().payload.value,'2026-12-25');
 // Data personalizada existente também pode ser atualizada com a nota.
 const update=writeBatch(compras);
 update.update(ref,{payload:{...original,vencimento1:'2026-12-29'},ordem:0,version:3,schemaVersion:1,updatedBy:COMPRAS,updatedAt:serverTimestamp()});
 update.update(dueRef,{payload:{key:`${receipt}_p1`,value:'2026-12-29'},ordem:0,version:2,schemaVersion:1,updatedBy:COMPRAS,updatedAt:serverTimestamp()});
 await assertSucceeds(update.commit());
 await assertFails(updateDoc(dueRef,{payload:{key:`${receipt}_p1`,value:'2026-12-30'},ordem:0,version:3,schemaVersion:1,updatedBy:COMPRAS,updatedAt:serverTimestamp()}));
 await assertSucceeds(setDoc(doc(diretoria,'dados_negocio/vencimentos_custom/items/d_00000000000000000000000000000704'),item({key:`${receipt}_p2`,value:'2026-12-30'},DIRETORIA)));
});

test('writer real de Compras atualiza NF e primeira parcela sem escrita parcial em conflito', async () => {
 const db=signed(COMPRAS), writer=createCompatWriter(db,COMPRAS);
 const rid='d_00000000000000000000000000000801', did='d_00000000000000000000000000000802';
 const rec={nf:'N',fornecedor:'F',numPedido:'P',vencimento1:'2026-12-01'};
 const key=`${rid}_p1`;
 await writer.saveAtomic([{type:'create',collection:'recebimentos',id:rid,payload:rec,order:0}]);
 await writer.saveAtomic([
  {type:'update',collection:'recebimentos',id:rid,payload:{...rec,vencimento1:'2026-12-15'},order:0,expectedVersion:1},
  {type:'create',collection:'vencimentos_custom',id:did,payload:{key,value:'2026-12-15'},order:0}
 ]);
 assert.equal((await getDoc(doc(db,`dados_negocio/recebimentos/items/${rid}`))).data().version,2);
 assert.equal((await getDoc(doc(db,`dados_negocio/vencimentos_custom/items/${did}`))).data().payload.value,'2026-12-15');
 await assert.rejects(writer.saveAtomic([
  {type:'update',collection:'recebimentos',id:rid,payload:{...rec,vencimento1:'2026-12-20'},order:0,expectedVersion:1},
  {type:'update',collection:'vencimentos_custom',id:did,payload:{key,value:'2026-12-20'},order:0,expectedVersion:1}
 ]),/Conflito de versão/);
 assert.equal((await getDoc(doc(db,`dados_negocio/vencimentos_custom/items/${did}`))).data().payload.value,'2026-12-15');
});

test('criar linha exige pai existente ou criado na mesma transação; não pode trocar de pai', async () => {
  const db=signed(RECEBIMENTO), parentId='d_00000000000000000000000000000021', lineId='d_00000000000000000000000000000022';
  await assertFails(setDoc(doc(db,`dados_negocio/pedido_linhas/items/${lineId}`),item({parentId,codigo:'S',descricao:'D',qtdPedida:1,qtdEntregue:0})));
  const batch=writeBatch(db);
  batch.set(doc(db,`dados_negocio/pedidos/items/${parentId}`),item(validOrder()));
  batch.set(doc(db,`dados_negocio/pedido_linhas/items/${lineId}`),item({parentId,codigo:'S',descricao:'D',qtdPedida:1,qtdEntregue:0}));
  await assertSucceeds(batch.commit());
  await assertFails(updateDoc(doc(db,`dados_negocio/pedido_linhas/items/${lineId}`), {payload:{parentId:'d_00000000000000000000000000000023',codigo:'S',descricao:'D',qtdPedida:1,qtdEntregue:0},ordem:0,version:2,schemaVersion:1,updatedBy:RECEBIMENTO,updatedAt:serverTimestamp()}));
});

test('lote de 100 documentos: um pedido e 99 linhas sintéticas', async () => {
 const db=signed(RECEBIMENTO), parent='d_00000000000000000000000000000100',batch=writeBatch(db);
 batch.set(doc(db,`dados_negocio/pedidos/items/${parent}`),item(validOrder()));
 for(let i=0;i<99;i++){const id=`d_${(i+1000).toString(16).padStart(32,'0')}`;batch.set(doc(db,`dados_negocio/pedido_linhas/items/${id}`),item({parentId:parent,codigo:'S'+i,descricao:'D',qtdPedida:1,qtdEntregue:0}));}
 await assertSucceeds(batch.commit());
 assert.equal((await getDocs(collection(db,'dados_negocio/pedido_linhas/items'))).size,99);
});

test('bloqueio temporário impede excluir pai sem conferir integridade das linhas', async () => {
 const db=signed(RECEBIMENTO), parent='d_00000000000000000000000000000101',line='d_00000000000000000000000000000102';
 await setDoc(doc(db,`dados_negocio/pedidos/items/${parent}`),item(validOrder()));
 await setDoc(doc(db,`dados_negocio/pedido_linhas/items/${line}`),item({parentId:parent,codigo:'S',descricao:'D',qtdPedida:1,qtdEntregue:0}));
 await assertFails(deleteDoc(doc(db,`dados_negocio/pedidos/items/${parent}`)));
 assert.equal((await getDoc(doc(db,`dados_negocio/pedidos/items/${parent}`))).exists(),true);
 assert.equal((await getDoc(doc(db,`dados_negocio/pedido_linhas/items/${line}`))).exists(),true);
});

test('writer real saveAtomic grava pai+linhas juntos e conflito não deixa gravação parcial', async () => {
  const db=signed(RECEBIMENTO), writer=createCompatWriter(db,RECEBIMENTO);
  const parent='d_00000000000000000000000000000201', line1='d_00000000000000000000000000000202', line2='d_00000000000000000000000000000203', line3='d_00000000000000000000000000000204';
  const p={numSolicitacao:'SOL-1',num:'PO-1',temPedidoOficial:true,cliente:'C',fornecedor:'F',gerente:'G',solicitante:'S',data:'2026-12-01',previsaoEntrega:'2026-12-10',status:'Pendente'};
  const l1={parentId:parent,codigo:'A',descricao:'Item A',qtdPedida:2,qtdEntregue:0};
  const l2={parentId:parent,codigo:'B',descricao:'Item B',qtdPedida:1,qtdEntregue:0};
  await writer.saveAtomic([
    {type:'create',collection:'pedidos',id:parent,payload:p,order:0},
    {type:'create',collection:'pedido_linhas',id:line1,payload:l1,order:0},
    {type:'create',collection:'pedido_linhas',id:line2,payload:l2,order:1}
  ]);
  assert.equal((await getDoc(doc(db,`dados_negocio/pedidos/items/${parent}`))).data().version,1);
  assert.equal((await getDoc(doc(db,`dados_negocio/pedido_linhas/items/${line1}`))).data().payload.parentId,parent);
  const changed={...p,status:'Parcial'};
  await assert.rejects(writer.saveAtomic([
    {type:'update',collection:'pedidos',id:parent,payload:changed,order:0,expectedVersion:9},
    {type:'create',collection:'pedido_linhas',id:line3,payload:{...l1,codigo:'C'},order:2}
  ]),/Conflito de versão/);
  assert.equal((await getDoc(doc(db,`dados_negocio/pedidos/items/${parent}`))).data().payload.status,'Pendente');
  assert.equal((await getDoc(doc(db,`dados_negocio/pedido_linhas/items/${line3}`))).exists(),false);
  await writer.saveAtomic([
    {type:'update',collection:'pedidos',id:parent,payload:changed,order:0,expectedVersion:1},
    {type:'update',collection:'pedido_linhas',id:line1,payload:{...l1,qtdEntregue:1},order:0,expectedVersion:1}
  ]);
  assert.equal((await getDoc(doc(db,`dados_negocio/pedidos/items/${parent}`))).data().payload.status,'Parcial');
  assert.equal((await getDoc(doc(db,`dados_negocio/pedido_linhas/items/${line1}`))).data().version,2);
});

test('somente Admin gerencia perfil de outra pessoa', async () => {
  const adminDb = signed(ADMIN), receivingDb = signed(RECEBIMENTO);
  const newProfile = {nome: 'Conta sintética', email: 'synthetic@example.test', perfil: 'compras', ativo: true};
  await assertSucceeds(setDoc(doc(adminDb, 'perfis/synthetic-new-user'), newProfile));
  await assertFails(setDoc(doc(receivingDb, 'perfis/synthetic-other-user'), newProfile));
  await assertFails(updateDoc(doc(adminDb, `perfis/${ADMIN}`), {perfil: 'compras'}));
  await assertFails(deleteDoc(doc(receivingDb, `perfis/${INACTIVE}`)));
});

test('AUDITORIA: todos os perfis ativos podem listar todas as 12 coleções de negócio', async () => {
  const names=['importacoes','pedidos','recebimentos','fornecedores','produtos','sla_fornecedor_produto','notificacoes','pagamentos_status','vencimentos_custom','importacao_linhas','pedido_linhas','recebimento_linhas'];
  const ids=Object.fromEntries(names.map((name,i)=>[name,`d_${String(i+1).padStart(32,'0')}`]));
  await env.withSecurityRulesDisabled(async ctx=>{
    for(const name of names) await setDoc(doc(ctx.firestore(),`dados_negocio/${name}/items/${ids[name]}`),{auditoria:'sintetica'});
  });
  for(const [label,uid] of [['Admin',ADMIN],['Recebimento',RECEBIMENTO],['Compras',COMPRAS],['Diretoria',DIRETORIA]]) {
    const db=signed(uid);
    for(const name of names) {
      const result=await getDocs(collection(db,`dados_negocio/${name}/items`));
      assert.equal(result.size,1,`${label} consegue listar ${name}`);
      const one=await getDoc(doc(db,`dados_negocio/${name}/items/${ids[name]}`));
      assert.equal(one.exists(),true,`${label} consegue ler get ${name}`);
    }
    console.log(`READ_AUDIT ${label}: ${names.length}/${names.length} coleções list/get`);
  }
});

test('leitura ampla aceita não concede escrita fora da matriz de perfis', async () => {
  const productId=n=>`d_${String(n).padStart(32,'0')}`;
  const paymentId=n=>`d_${String(n).padStart(32,'0')}`;
  const payloadProduct={cliente:'C',codigo:'SKU-AUDIT',descricao:'Teste de auditoria'};
  const payloadPayment={key:`${ID}_p1`,value:true};
  // Admin, Recebimento e Compras preservam a escrita de catálogo.
  for(const uid of [ADMIN,RECEBIMENTO,COMPRAS]) {
    await assertSucceeds(setDoc(doc(signed(uid),`dados_negocio/produtos/items/${productId(uid===ADMIN?991:uid===RECEBIMENTO?992:993)}`),item(payloadProduct,uid)));
  }
  // Diretoria não recebe escrita de catálogo por aceitar leitura ampla.
  await assertFails(setDoc(doc(signed(DIRETORIA),`dados_negocio/produtos/items/${productId(994)}`),item(payloadProduct,DIRETORIA)));
  // Diretoria e Recebimento podem gravar dados de pagamento conforme a matriz;
  // Compras continua sem permissão para alterar status de pagamento.
  await assertSucceeds(setDoc(doc(signed(DIRETORIA),`dados_negocio/pagamentos_status/items/${paymentId(995)}`),item(payloadPayment,DIRETORIA)));
  await assertSucceeds(setDoc(doc(signed(RECEBIMENTO),`dados_negocio/pagamentos_status/items/${paymentId(996)}`),item(payloadPayment,RECEBIMENTO)));
  await assertFails(setDoc(doc(signed(COMPRAS),`dados_negocio/pagamentos_status/items/${paymentId(997)}`),item(payloadPayment,COMPRAS)));
});

test('matriz de criação: 4 perfis x 12 coleções', async () => {
  await seedMatrixParents();
  let n=1000;
  for (const [role,uid] of ROLE_UIDS) for (const name of BUSINESS_COLLECTIONS) {
    const ref=doc(signed(uid),`dados_negocio/${name}/items/${matrixDocId(n++)}`);
    const allowed=writeAllowed(role,name) && !(role==='compras' && name==='vencimentos_custom');
    const op=setDoc(ref,item(validPayloadFor(name),uid));
    if (allowed) await assertSucceeds(op,`${role} cria ${name}`); else await assertFails(op,`${role} não cria ${name}`);
  }
});

test('matriz de atualização: 4 perfis x 12 coleções e exceção financeira da NF', async () => {
  await seedMatrixParents();
  let n=2000;
  const fixtures=[];
  await env.withSecurityRulesDisabled(async ctx=>{
    for (const [role,uid] of ROLE_UIDS) for (const name of BUSINESS_COLLECTIONS) {
      const id=matrixDocId(n++), payload=validPayloadFor(name);
      fixtures.push({role,uid,name,id,payload});
      await setDoc(doc(ctx.firestore(),`dados_negocio/${name}/items/${id}`),{payload,version:1});
    }
  });
  for (const f of fixtures) {
    const ref=doc(signed(f.uid),`dados_negocio/${f.name}/items/${f.id}`);
    let payload={...f.payload};
    let allowed=writeAllowed(f.role,f.name);
    if (f.role==='compras' && f.name==='vencimentos_custom') allowed=false; // must be coordinated with the first NF installment
    if (f.role==='diretoria' && f.name==='recebimentos') {
      allowed=true; payload={...payload,vencimento1:'2026-12-31'};
    } else if (allowed && f.name==='recebimentos') {
      payload={...payload,responsavel:'Atualizado'};
    }
    const op=updateDoc(ref,item(payload,f.uid,{version:2}));
    if (allowed) await assertSucceeds(op,`${f.role} atualiza ${f.name}`); else await assertFails(op,`${f.role} não atualiza ${f.name}`);
  }
});

test('matriz de exclusão: pais e linhas seguem bloqueados; demais ações por perfil', async () => {
  let n=3000;
  const fixtures=[];
  await env.withSecurityRulesDisabled(async ctx=>{
    for (const [role,uid] of ROLE_UIDS) for (const name of BUSINESS_COLLECTIONS) {
      const id=matrixDocId(n++), payload=validPayloadFor(name);
      fixtures.push({role,uid,name,id});
      await setDoc(doc(ctx.firestore(),`dados_negocio/${name}/items/${id}`),{payload,version:1});
    }
  });
  for (const f of fixtures) {
    const ref=doc(signed(f.uid),`dados_negocio/${f.name}/items/${f.id}`);
    const allowed=writeAllowed(f.role,f.name) && !PROTECTED_DELETE.has(f.name);
    const op=deleteDoc(ref);
    if (allowed) await assertSucceeds(op,`${f.role} exclui ${f.name}`); else await assertFails(op,`${f.role} não exclui ${f.name}`);
  }
});

test('exclusão coordenada de pais, linhas e parcelas segue bloqueada e não apaga parcialmente', async () => {
  const db=signed(ADMIN);
  const fixtures=[
    ['importacoes','d_00000000000000000000000000001001',{mes:'2026-12',data:'2026-12-01'}],
    ['importacao_linhas','d_00000000000000000000000000001002',{parentId:'d_00000000000000000000000000001001',cliente:'C',codigo:'SKU',descricao:'L',saldo:1,saidas:0}],
    ['pedidos','d_00000000000000000000000000001003',{num:'PO-X',cliente:'C',status:'Pendente'}],
    ['pedido_linhas','d_00000000000000000000000000001004',{parentId:'d_00000000000000000000000000001003',codigo:'SKU',descricao:'L',qtdPedida:1,qtdEntregue:0}],
    ['recebimentos','d_00000000000000000000000000001005',{nf:'NF-X',fornecedor:'F',numPedido:'PO-X'}],
    ['recebimento_linhas','d_00000000000000000000000000001006',{parentId:'d_00000000000000000000000000001005',codigo:'SKU',qtd:1,vUnit:1,vTotal:1,pIcms:0,vIcms:0,pIpi:0,vIpi:0}],
    ['pagamentos_status','d_00000000000000000000000000001007',{key:'d_00000000000000000000000000001005_p1',value:false}],
    ['vencimentos_custom','d_00000000000000000000000000001008',{key:'d_00000000000000000000000000001005_p1',value:'2026-12-30'}]
  ];
  await env.withSecurityRulesDisabled(async ctx=>{
    for(const [name,id,payload] of fixtures) await setDoc(doc(ctx.firestore(),`dados_negocio/${name}/items/${id}`),{payload,version:1});
  });
  const batch=writeBatch(db);
  for(const [name,id] of fixtures) batch.delete(doc(db,`dados_negocio/${name}/items/${id}`));
  await assertFails(batch.commit());
  await env.withSecurityRulesDisabled(async ctx=>{
    for(const [name,id] of fixtures) {
      const snap=await getDoc(doc(ctx.firestore(),`dados_negocio/${name}/items/${id}`));
      assert.equal(snap.exists(),true,`falha atômica preserva ${name}/${id}`);
    }
  });
});

test('bloqueia caminho legado e coleção não autorizada', async () => {
  const db = signed(RECEBIMENTO);
  await assertFails(getDoc(doc(db, 'pcp_compras_randstad/banco_principal')));
  await assertFails(setDoc(doc(db, `dados_negocio/nao_permitida/items/${ID}`), item({x: 1})));
});

test('bloqueia campo desconhecido no payload raiz', async () => {
  const db = signed(RECEBIMENTO);
  await assertFails(setDoc(doc(db, `dados_negocio/pedidos/items/${ID}`), item({...validOrder(), campoExtra: 'não previsto'})));
});

test('bloqueia campo sensível em objeto dentro de lista', async () => {
  const db = signed(RECEBIMENTO);
  await assertFails(setDoc(doc(db, `dados_negocio/pedidos/items/${ID}`), item({
    ...validOrder(), itens: [{codigo: 'SKU-1', quantidade: 1, credenciais: {senha: 'valor-sintético'}}]
  })));
});

test('campos tipados de outras coleções também rejeitam mapas e listas', async () => {
  const db = signed(RECEBIMENTO);
  await assertFails(setDoc(doc(db, `dados_negocio/fornecedores/items/${ID}`), item({nome:{senha:'x'},cnpj:'sintético'})));
  await assertFails(setDoc(doc(db, `dados_negocio/produtos/items/d_00000000000000000000000000000002`), item({cliente:'C',codigo:'S',descricao:['texto']})));
  await assertFails(setDoc(doc(db, `dados_negocio/pagamentos_status/items/d_00000000000000000000000000000003`), item({key:'d_00000000000000000000000000000001_p1',value:{pago:true}})));
  await assertFails(setDoc(doc(db, `dados_negocio/vencimentos_custom/items/d_00000000000000000000000000000004`), item({key:'d_00000000000000000000000000000001_p1',value:['2026-12-01']})));
});

test('payloads planos mínimos das doze coleções são aceitos', async () => {
  const db = signed(RECEBIMENTO);
  await env.withSecurityRulesDisabled(async ctx => {for (const c of ['importacoes','pedidos','recebimentos']) await setDoc(doc(ctx.firestore(),`dados_negocio/${c}/items/${ID}`), item({},RECEBIMENTO));});
  const rows = [
    ['importacoes', {mes:'2026-12',data:'2026-12-01'}],
    ['pedidos', validOrder()],
    ['recebimentos', {nf:'NF-1',fornecedor:'Fornecedor sintético',numPedido:'PO-1'}],
    ['fornecedores', {nome:'Fornecedor sintético',cnpj:'00000000000000'}],
    ['produtos', {cliente:'C',codigo:'SKU-1',descricao:'Item'}],
    ['sla_fornecedor_produto', {fornecedor:'Fornecedor sintético',codigo:'SKU-1'}],
    ['notificacoes', {id:'n-1',tipo:'info',titulo:'Teste',mensagem:'Sintética'}],
    ['importacao_linhas', {parentId:'d_00000000000000000000000000000001',cliente:'C',codigo:'SKU-I',descricao:'Item importado',saldo:null,saidas:0}],
    ['pedido_linhas', {parentId:'d_00000000000000000000000000000001',codigo:'SKU-P',descricao:'Item pedido',qtdPedida:2,qtdEntregue:0}],
    ['recebimento_linhas', {parentId:'d_00000000000000000000000000000001',codigo:'SKU-R',qtd:1,vUnit:10,vTotal:10,pIcms:0,vIcms:0,pIpi:0,vIpi:0}],
    ['pagamentos_status', {key:'d_00000000000000000000000000000001_p60',value:true}],
    ['vencimentos_custom', {key:'d_00000000000000000000000000000001_p1',value:'2026-12-31'}]
  ];
  for (let i=0;i<rows.length;i++) {
    const id=`d_${String(i+10).padStart(32,'0')}`;
    await assertSucceeds(setDoc(doc(db, `dados_negocio/${rows[i][0]}/items/${id}`), item(rows[i][1])));
  }
});

test('nenhum campo permitido nas doze coleções aceita objeto ou lista como valor', async () => {
  const db=signed(RECEBIMENTO);
  const cases=[
    ['importacoes',{mes:'2026-12',data:'2026-12-01'}],
    ['pedidos',{numSolicitacao:'S-1',num:'PO-1',temPedidoOficial:true,cliente:'C',fornecedor:'F',gerente:'G',solicitante:'S',data:'2026-12-01',previsaoEntrega:'2026-12-15',status:'Pendente'}],
    ['recebimentos',{id:'r',pedidoSyncId:'d_00000000000000000000000000000001',numPedido:'P',data:'2026-12-01',dataEmissao:'2026-12-01',nf:'N',fornecedor:'F',responsavel:'R',volume:1,avaria:'Não',valorFrete:0,condicaoPagto:'À Vista',vencimento1:'',intervaloDias:30,prazoDias:0,prazoDescricao:'',valorProdutos:10,valorICMS:0,valorIPI:0,valorNota:10,qtdTotal:1,timestamp:'2026-12-01'}],
    ['fornecedores',{nome:'F',cnpj:'00000000000000',endereco:'Rua',cep:'00000000',uf:'SP',telefone:'11900000000',slaEntrega:5}],
    ['produtos',{cliente:'C',codigo:'S',descricao:'D',categoria:'Cat',prazoFabricacao:1,prazoEntrega:2,unidade:'UN'}],
    ['sla_fornecedor_produto',{fornecedor:'F',codigo:'S',descricao:'D',prazoFabricacao:1,prazoEntrega:2}],
    ['notificacoes',{id:'N',tipo:'info',titulo:'T',mensagem:'M',aba:'pedidos',criadoEm:'2026-12-01'}],
    ['importacao_linhas',{parentId:'d_00000000000000000000000000000001',cliente:'C',codigo:'S',descricao:'D',saldo:1,saidas:0}],
    ['pedido_linhas',{parentId:'d_00000000000000000000000000000001',codigo:'S',descricao:'D',qtdPedida:1,qtdEntregue:0}],
    ['recebimento_linhas',{parentId:'d_00000000000000000000000000000001',codigo:'S',qtd:1,vUnit:1,vTotal:1,pIcms:0,vIcms:0,pIpi:0,vIpi:0}],
    ['pagamentos_status',{key:'d_00000000000000000000000000000001_p1',value:true}],
    ['vencimentos_custom',{key:'d_00000000000000000000000000000001_p1',value:'2026-12-31'}]
  ];
  // As linhas só demonstram validação de tipos se seus pais existirem;
  // sem isso, a regra rejeitaria mesmo que aceitasse os campos inválidos.
  await env.withSecurityRulesDisabled(async ctx => {
    const seed=ctx.firestore();
    const parents=[['importacoes',{mes:'2026-12',data:'2026-12-01'}],['pedidos',validOrder()],['recebimentos',{nf:'N',fornecedor:'F',numPedido:'P'}]];
    for(const [c,payload] of parents) await setDoc(doc(seed,`dados_negocio/${c}/items/${ID}`),item(payload));
  });
  let n=100, validId=600;
  for(const [collectionName,base] of cases){
    const baseline=`d_${String(validId++).padStart(32,'0')}`;
    await assertSucceeds(setDoc(doc(db,`dados_negocio/${collectionName}/items/${baseline}`),item(base)));
    for(const field of Object.keys(base)){
      for(const bad of [{injetado:'x'},['x']]){
        const kind=Array.isArray(bad)?'list':'map';
        console.log(`TYPE_PROBE ${collectionName}.${field}=${kind}`);
        const payload={...base,[field]:bad};
        const id=`d_${String(n++).padStart(32,'0')}`;
        await assertFails(setDoc(doc(db,`dados_negocio/${collectionName}/items/${id}`),item(payload)));
      }
    }
  }
});

test('diagnóstico: atualização real de NF existente rejeita tipos inválidos em cada campo', async () => {
 const db=signed(RECEBIMENTO), id='d_00000000000000000000000000000901';
 const ref=doc(db,`dados_negocio/recebimentos/items/${id}`);
 const full={id:'r',pedidoSyncId:ID,numPedido:'P',data:'2026-12-01',dataEmissao:'2026-12-01',nf:'N',fornecedor:'F',responsavel:'R',volume:1,avaria:'Não',valorFrete:0,condicaoPagto:'À Vista',vencimento1:'',intervaloDias:30,prazoDias:0,prazoDescricao:'',valorProdutos:10,valorICMS:0,valorIPI:0,valorNota:10,qtdTotal:1,timestamp:'2026-12-01'};
 await assertSucceeds(setDoc(ref,item(full)));
 for(const field of Object.keys(full)) {
  console.log(`UPDATE_PROBE ${field}`);
  await assertFails(updateDoc(ref,{payload:{...full,[field]:{injetado:'x'}},ordem:0,version:2,schemaVersion:1,updatedBy:RECEBIMENTO,updatedAt:serverTimestamp()}));
 }
 console.log('UPDATE_PROBE controle_valido');
 await assertSucceeds(updateDoc(ref,{payload:{...full,responsavel:'Alterado'},ordem:0,version:2,schemaVersion:1,updatedBy:RECEBIMENTO,updatedAt:serverTimestamp()}));
});

test('linhas filhas exigem IDs de pai opacos e campos planos fechados', async () => {
  const db=signed(RECEBIMENTO);
  await env.withSecurityRulesDisabled(async ctx => {await setDoc(doc(ctx.firestore(),`dados_negocio/pedidos/items/${ID}`), item(validOrder()));});
  await assertSucceeds(setDoc(doc(db,`dados_negocio/pedido_linhas/items/d_00000000000000000000000000000015`),item({parentId:'d_00000000000000000000000000000001',codigo:'SKU-1',descricao:'Item',qtdPedida:1,qtdEntregue:0})));
  await assertFails(setDoc(doc(db,`dados_negocio/pedido_linhas/items/d_00000000000000000000000000000016`),item({parentId:'PO-1',codigo:'SKU-1',descricao:'Item',qtdPedida:1,qtdEntregue:0})));
  await assertFails(setDoc(doc(db,`dados_negocio/pedido_linhas/items/d_00000000000000000000000000000017`),item({parentId:'d_00000000000000000000000000000001',codigo:'SKU-1',descricao:'Item',qtdPedida:1,qtdEntregue:0,extra:'x'})));
  await assertFails(setDoc(doc(db,`dados_negocio/pedidos/items/d_00000000000000000000000000000018`),item({num:'P-1',cliente:'C',status:'Pendente',itens:[{codigo:'SKU-1'}]})));
});

test('chaves de parcela e formato básico de vencimento são restringidos', async () => {
  const db=signed(RECEBIMENTO);
  await assertFails(setDoc(doc(db, `dados_negocio/pagamentos_status/items/${ID}`), item({key:'qualquer_p61',value:true})));
  await assertFails(setDoc(doc(db, `dados_negocio/vencimentos_custom/items/${ID}`), item({key:'d_00000000000000000000000000000001_p1',value:'31/12/2026'})));
});

test('campos opcionais aceitam ausência e recusam tipos, nulos, tamanhos e valores negativos', async () => {
  const db=signed(RECEBIMENTO);
  const id=n=>`d_${String(n).padStart(32,'0')}`;
  const path=(c,n)=>doc(db,`dados_negocio/${c}/items/${id(n)}`);
  await assertSucceeds(setDoc(path('pedidos',900),item({num:'P',cliente:'C',status:'Pendente'})));
  await assertSucceeds(setDoc(path('pedidos',901),item({...validOrder(),temPedidoOficial:false,fornecedor:''})));
  await assertFails(setDoc(path('pedidos',902),item({...validOrder(),temPedidoOficial:null})));
  await assertFails(setDoc(path('pedidos',903),item({...validOrder(),temPedidoOficial:'false'})));
  await assertFails(setDoc(path('pedidos',904),item({...validOrder(),fornecedor:'x'.repeat(501)})));
  await assertFails(setDoc(path('pedidos',905),item({...validOrder(),fornecedor:null})));
  await assertSucceeds(setDoc(path('recebimentos',906),item({nf:'N',fornecedor:'F',numPedido:'P',volume:0,prazoDias:0})));
  await assertSucceeds(setDoc(path('recebimentos',907),item({nf:'N',fornecedor:'F',numPedido:'P',prazoDias:'30'})));
  await assertFails(setDoc(path('recebimentos',908),item({nf:'N',fornecedor:'F',numPedido:'P',volume:-1})));
  await assertFails(setDoc(path('recebimentos',909),item({nf:'N',fornecedor:'F',numPedido:'P',volume:null})));
  await assertFails(setDoc(path('recebimentos',910),item({nf:'N',fornecedor:'F',numPedido:'P',prazoDias:true})));
  await assertFails(setDoc(path('recebimentos',911),item({nf:'N',fornecedor:'F',numPedido:'P',senha:'segredo-ficticio'})));
});

test('bloqueio provisório impede apagar linhas sem atualizar pai', async () => {
  const db=signed(RECEBIMENTO);
  const id=n=>`d_${String(n).padStart(32,'0')}`;
  const pairs=[
    ['importacoes','importacao_linhas',{mes:'2026-12',data:'2026-12-01'}, {cliente:'C',codigo:'S',descricao:'D',saldo:1,saidas:0}],
    ['pedidos','pedido_linhas',validOrder(),{codigo:'S',descricao:'D',qtdPedida:1,qtdEntregue:0}],
    ['recebimentos','recebimento_linhas',{nf:'N',fornecedor:'F',numPedido:'P'}, {codigo:'S',qtd:1,vUnit:1,vTotal:1,pIcms:0,vIcms:0,pIpi:0,vIpi:0}]
  ];
  let n=1000;
  for(const [pc,lc,payload,line] of pairs){
    const parent=id(n++), child=id(n++);
    const pref=doc(db,`dados_negocio/${pc}/items/${parent}`);
    const lref=doc(db,`dados_negocio/${lc}/items/${child}`);
    const batch=writeBatch(db);
    batch.set(pref,item(payload)); batch.set(lref,item({...line,parentId:parent}));
    await assertSucceeds(batch.commit());
    await assertFails(deleteDoc(lref));
    assert.equal((await getDoc(pref)).data().version,1);
    assert.equal((await getDoc(lref)).exists(),true);
  }
});

test('controle otimista só aceita incremento de versão e timestamp do servidor', async () => {
  const db = signed(RECEBIMENTO), ref = doc(db, `dados_negocio/pedidos/items/${ID}`);
  await assertSucceeds(setDoc(ref, item(validOrder())));
  await assertSucceeds(updateDoc(ref, {payload: validOrder(), ordem: 0, version: 2, schemaVersion: 1, updatedBy: RECEBIMENTO, updatedAt: serverTimestamp()}));
  await assertFails(updateDoc(ref, {payload: validOrder(), ordem: 0, version: 4, schemaVersion: 1, updatedBy: RECEBIMENTO, updatedAt: serverTimestamp()}));
});

test('consulta simples da coleção de pedidos é avaliada pelas Rules', async () => {
  const db = signed(RECEBIMENTO);
  await assertSucceeds(setDoc(doc(db, `dados_negocio/pedidos/items/${ID}`), item(validOrder())));
  await assertSucceeds(getDocs(collection(db, 'dados_negocio/pedidos/items')));
});

test('rejeita mapa aninhado em campo de texto permitido', async () => {
  const db = signed(RECEBIMENTO);
  await assertFails(setDoc(doc(db, `dados_negocio/pedidos/items/${ID}`), item({...validOrder(), fornecedor: {senha: 'sintética'}})));
});

test('incompatibilidade registrada: Rules atuais bloqueiam pedido completo legado com itens', async () => {
  const db = signed(RECEBIMENTO);
  await assertFails(setDoc(doc(db, `dados_negocio/pedidos/items/${ID}`), item({num:'PO-1',cliente:'CLIENTE',status:'Pendente',itens:[{codigo:'SKU-1',descricao:'Item',qtdPedida:1,qtdEntregue:0}]})));
});
