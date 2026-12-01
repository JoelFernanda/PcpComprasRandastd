/* CRUD por documento com controle otimista de versão. Protótipo local; não integrado.
   IDs estáveis devem vir do chamador; não faz substituição cega do banco inteiro.
   Rules do Firestore são a autorização real, não as verificações deste módulo. */
(function (root) {
  'use strict';
  const ALLOWED = Object.freeze(['importacoes','importacao_linhas','pedidos','pedido_linhas','recebimentos','recebimento_linhas','fornecedores','produtos','sla_fornecedor_produto','notificacoes','pagamentos_status','vencimentos_custom']);
  const SENSITIVE = Object.freeze(['senha','password','chavemestra','usuarios','users','credential','credentials','apikey','privatekey','token','syncid','syncmeta']);
  const MAX_BYTES = 900000;
  const ID_RE = /^d_[0-9a-f]{32}$/;
  if(!root.PCPPayloadSchema||typeof root.PCPPayloadSchema.validate!=='function')throw new Error('Validador local de schema ausente.');

  function criar(firestore, authRuntime, serverTimestamp) {
    if (!firestore || typeof firestore.collection !== 'function') throw new Error('Firestore compat ausente.');
    if (!authRuntime || typeof authRuntime.podeAcessarDados !== 'function' || typeof authRuntime.usuario !== 'function') throw new Error('Runtime de autenticação obrigatório.');
    if (typeof serverTimestamp !== 'function') throw new Error('Informe FieldValue.serverTimestamp do Firebase.');
    function sessao() {
      const u=authRuntime.usuario();
      if(!authRuntime.podeAcessarDados()||!u||!u.uid) throw new Error('Sessão ativa obrigatória.');
      return u.uid;
    }
    function validarPath(colecao,id) {
      if(ALLOWED.indexOf(colecao)<0) throw new Error('Coleção fora da lista permitida.');
      if(typeof id!=='string'||!ID_RE.test(id)) throw new Error('ID opaco interno inválido.');
    }
    function validarPayload(colecao,payload) {
      if(!payload||typeof payload!=='object'||Array.isArray(payload)) throw new Error('O payload do registro precisa ser um objeto.');
      function visit(v,path) {
        if(v===null || typeof v!=='object') return;
        Object.keys(v).forEach(function(k) {
          const norm=k.toLowerCase().replace(/[^a-z0-9]/g,'');
          if(SENSITIVE.indexOf(norm)>=0) throw new Error('Campo sensível não pode ser armazenado nos dados de negócio: '+path+k);
          visit(v[k],path+k+'.');
        });
      }
      visit(payload,'');
      root.PCPPayloadSchema.validate(colecao,payload);
      const bytes=unescape(encodeURIComponent(JSON.stringify(payload))).length;
      if(bytes>MAX_BYTES) throw new Error('Registro excede o limite preventivo de tamanho.');
      return JSON.parse(JSON.stringify(payload));
    }
    function ref(colecao,id) { return firestore.collection('dados_negocio').doc(colecao).collection('items').doc(id); }
    function save(colecao,id,payload,order,expectedVersion) {
      const uid=sessao(); validateOrder(order); validarPath(colecao,id); const safe=validarPayload(colecao,payload);
      if(expectedVersion!==null && (!Number.isInteger(expectedVersion)||expectedVersion<1)) return Promise.reject(new Error('Versão esperada inválida.'));
      const document=ref(colecao,id);
      return firestore.runTransaction(function(tx) {
        return tx.get(document).then(function(snapshot) {
          if(uid!==sessao()) throw new Error('A sessão mudou durante a gravação.');
          const exists=!!(snapshot&&snapshot.exists);
          const current=exists?snapshot.data():null;
          if(expectedVersion===null && exists) throw new Error('Conflito: registro já existe; recarregue antes de alterar.');
          if(expectedVersion!==null && (!exists || current.version!==expectedVersion)) throw new Error('Conflito: a versão mudou; recarregue antes de salvar.');
          const next=(exists?current.version:0)+1;
          tx.set(document,{payload:safe,ordem:order,version:next,schemaVersion:1,updatedBy:uid,updatedAt:serverTimestamp()});
          return {id:id,version:next};
        });
      }); // Uma mudança de sessão após o commit não desfaz a gravação confirmada.
    }
    function validateOrder(order) {
      if(!(typeof order==='number'&&Number.isFinite(order)) && !(typeof order==='string'&&order.length<=160)) throw new Error('Ordem inválida.');
    }
    function remove(colecao,id,expectedVersion) {
      const uid=sessao(); validarPath(colecao,id);
      if(!Number.isInteger(expectedVersion)||expectedVersion<1) return Promise.reject(new Error('Informe a versão carregada para excluir.'));
      const document=ref(colecao,id);
      return firestore.runTransaction(function(tx) {
        return tx.get(document).then(function(snapshot) {
          if(uid!==sessao()) throw new Error('A sessão mudou durante a exclusão.');
          if(!snapshot||!snapshot.exists||snapshot.data().version!==expectedVersion) throw new Error('Conflito: registro mudou ou já foi removido.');
          tx.delete(document);
          return {id:id,deleted:true};
        });
      }); // Uma mudança de sessão após o commit não desfaz a exclusão confirmada.
    }
    /* Operações explícitas de uma única ação de negócio; não recebe um banco inteiro.
       Caller deve construir a intenção com a versão que ele realmente leu. */
    function saveAtomic(ops) {
      const uid=sessao();
      if(!Array.isArray(ops)||ops.length===0||ops.length>100) throw new Error('Informe de 1 a 100 alterações explícitas.');
      const seen=Object.create(null); let total=0;
      const prepared=ops.map(function(op){
        if(!op || ['create','update','delete'].indexOf(op.type)<0) throw new Error('Operação inválida.');
        validarPath(op.collection,op.id);
        const key=op.collection+'/'+op.id;
        if(seen[key]) throw new Error('Documento repetido na mesma ação.'); seen[key]=true;
        if(op.type!=='create'&&(!Number.isInteger(op.expectedVersion)||op.expectedVersion<1)) throw new Error('Versão esperada inválida.');
        if(op.type==='create'&&op.expectedVersion!=null) throw new Error('Criação não deve possuir versão anterior.');
        const item={type:op.type,ref:ref(op.collection,op.id),id:op.id,expectedVersion:op.expectedVersion};
        if(op.type!=='delete') {
          validateOrder(op.order);item.order=op.order;item.payload=validarPayload(op.collection,op.payload);
          total+=unescape(encodeURIComponent(JSON.stringify(item.payload))).length;
          if(total>8000000) throw new Error('Ação excede o limite preventivo de tamanho.');
        }
        return item;
      });
      return firestore.runTransaction(function(tx){
        if(uid!==sessao()) throw new Error('A sessão mudou antes da gravação.');
        return Promise.all(prepared.map(function(item){return tx.get(item.ref);})).then(function(snaps){
          if(uid!==sessao()) throw new Error('A sessão mudou durante a gravação.');
          prepared.forEach(function(item,i){
            const snap=snaps[i], exists=!!(snap&&snap.exists), current=exists?snap.data():null;
            if(item.type==='create'&&exists) throw new Error('Conflito: registro já existe; nenhuma alteração foi salva.');
            if(item.type!=='create'&&(!exists||!current||current.version!==item.expectedVersion)) throw new Error('Conflito de versão; nenhuma alteração foi salva.');
          });
          prepared.forEach(function(item){
            if(item.type==='delete') tx.delete(item.ref);
            else tx.set(item.ref,{payload:item.payload,ordem:item.order,version:item.type==='create'?1:item.expectedVersion+1,schemaVersion:1,updatedBy:uid,updatedAt:serverTimestamp()});
          });
          return {quantidade:prepared.length};
        });
      });
    }
    return Object.freeze({
      saveAtomic:saveAtomic,
      create:function(c,id,p,o){return save(c,id,p,o,null);},
      update:function(c,id,p,o,v){return save(c,id,p,o,v);},
      delete:function(c,id,v){return remove(c,id,v);},
      collections:function(){return ALLOWED.slice();}
    });
  }
  root.PCPFirestoreWriteRepository=Object.freeze({criar:criar,collections:ALLOWED.slice()});
})(typeof globalThis!=='undefined'?globalThis:window);
