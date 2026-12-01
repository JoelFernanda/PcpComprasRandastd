'use strict';
const {after, before, beforeEach, test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {assertFails, assertSucceeds, initializeTestEnvironment} = require('@firebase/rules-unit-testing');
const {collection, deleteDoc, doc, getDoc, getDocs, serverTimestamp, setDoc, updateDoc} = require('firebase/firestore');

// Projeto demo e Firestore Emulator apenas: sem credenciais/configuração do Firebase real.
const PROJECT_ID = 'demo-pcp-compras-randstad';
const RULES_PATH = join(__dirname, 'firestore.rules');
const ADMIN = 'synthetic-admin';
const RECEBIMENTO = 'synthetic-recebimento';
const INACTIVE = 'synthetic-inactive';
const ID = 'd_00000000000000000000000000000001';
let env;
const anon = () => env.unauthenticatedContext().firestore();
const signed = uid => env.authenticatedContext(uid).firestore();
function item(payload, uid = RECEBIMENTO, overrides = {}) {
  return {payload, ordem: 0, version: 1, schemaVersion: 1, updatedBy: uid, updatedAt: serverTimestamp(), ...overrides};
}
const validOrder = () => ({num:'PO-1', cliente:'CLIENTE', status:'Pendente'});
async function seedProfiles() {
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'perfis', ADMIN), {nome: 'Gestor sintético', email: 'admin@example.test', perfil: 'admin', ativo: true});
    await setDoc(doc(db, 'perfis', RECEBIMENTO), {nome: 'Recebimento sintético', email: 'recebimento@example.test', perfil: 'recebimento', ativo: true});
    await setDoc(doc(db, 'perfis', INACTIVE), {nome: 'Inativo sintético', email: 'inativo@example.test', perfil: 'recebimento', ativo: false});
  });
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

test('somente Admin gerencia perfil de outra pessoa', async () => {
  const adminDb = signed(ADMIN), receivingDb = signed(RECEBIMENTO);
  const newProfile = {nome: 'Conta sintética', email: 'synthetic@example.test', perfil: 'compras', ativo: true};
  await assertSucceeds(setDoc(doc(adminDb, 'perfis/synthetic-new-user'), newProfile));
  await assertFails(setDoc(doc(receivingDb, 'perfis/synthetic-other-user'), newProfile));
  await assertFails(updateDoc(doc(adminDb, `perfis/${ADMIN}`), {perfil: 'compras'}));
  await assertFails(deleteDoc(doc(receivingDb, `perfis/${INACTIVE}`)));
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

test('payloads planos mínimos das nove coleções são aceitos', async () => {
  const db = signed(RECEBIMENTO);
  const rows = [
    ['importacoes', {mes:'2026-12',data:'2026-12-01'}],
    ['pedidos', validOrder()],
    ['recebimentos', {nf:'NF-1',fornecedor:'Fornecedor sintético',numPedido:'PO-1'}],
    ['fornecedores', {nome:'Fornecedor sintético',cnpj:'00000000000000'}],
    ['produtos', {cliente:'C',codigo:'SKU-1',descricao:'Item'}],
    ['sla_fornecedor_produto', {fornecedor:'Fornecedor sintético',codigo:'SKU-1'}],
    ['notificacoes', {id:'n-1',tipo:'info',titulo:'Teste',mensagem:'Sintética'}],
    ['pagamentos_status', {key:'d_00000000000000000000000000000001_p60',value:true}],
    ['vencimentos_custom', {key:'d_00000000000000000000000000000001_p1',value:'2026-12-31'}]
  ];
  for (let i=0;i<rows.length;i++) {
    const id=`d_${String(i+10).padStart(32,'0')}`;
    await assertSucceeds(setDoc(doc(db, `dados_negocio/${rows[i][0]}/items/${id}`), item(rows[i][1])));
  }
});

test('chaves de parcela e formato básico de vencimento são restringidos', async () => {
  const db=signed(RECEBIMENTO);
  await assertFails(setDoc(doc(db, `dados_negocio/pagamentos_status/items/${ID}`), item({key:'qualquer_p61',value:true})));
  await assertFails(setDoc(doc(db, `dados_negocio/vencimentos_custom/items/${ID}`), item({key:'d_00000000000000000000000000000001_p1',value:'31/12/2026'})));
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
