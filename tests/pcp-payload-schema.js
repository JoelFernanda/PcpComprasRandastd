/* Validação estrutural do cliente para reduzir gravação acidental de payloads desconhecidos.
   NÃO substitui as Firestore Rules: cliente pode ser alterado/contornado. */
(function(root){
 'use strict';
 const fields={
  importacoes:{mes:'s',data:'s'},
  importacao_linhas:{parentId:'s',cliente:'s',codigo:'s',descricao:'s',saldo:'n0',saidas:'n'},
  pedidos:{numSolicitacao:'s',num:'s',temPedidoOficial:'b',cliente:'s',fornecedor:'s',gerente:'s',solicitante:'s',data:'s',previsaoEntrega:'s',status:'s'},
  pedido_linhas:{parentId:'s',codigo:'s',descricao:'s',qtdPedida:'n',qtdEntregue:'n'},
  recebimentos:{id:'s',pedidoSyncId:'s',numPedido:'s',data:'s',dataEmissao:'s',nf:'s',fornecedor:'s',responsavel:'s',volume:'n',avaria:'s',valorFrete:'n',condicaoPagto:'s',vencimento1:'s',intervaloDias:'n',prazoDias:'sn',prazoDescricao:'s',valorProdutos:'n',valorICMS:'n',valorIPI:'n',valorNota:'n',qtdTotal:'n',timestamp:'s'},
  recebimento_linhas:{parentId:'s',codigo:'s',qtd:'n',vUnit:'n',vTotal:'n',pIcms:'n',vIcms:'n',pIpi:'n',vIpi:'n'},
  fornecedores:{nome:'s',cnpj:'s',endereco:'s',cep:'s',uf:'s',telefone:'s',slaEntrega:'n'},
  produtos:{cliente:'s',codigo:'s',descricao:'s',categoria:'s',prazoFabricacao:'n',prazoEntrega:'n',unidade:'s'},
  sla_fornecedor_produto:{fornecedor:'s',codigo:'s',descricao:'s',prazoFabricacao:'n',prazoEntrega:'n'},
  notificacoes:{id:'s',tipo:'s',titulo:'s',mensagem:'s',aba:'s',criadoEm:'s'},
  pagamentos_status:{key:'s',value:'b'},
  vencimentos_custom:{key:'s',value:'s'}
 };
 const itemFields={
  importacoes:['cliente','codigo','descricao','saldo','saidas'],
  pedidos:['codigo','descricao','qtdPedida','qtdEntregue'],
  recebimentos:['codigo','qtd','vUnit','vTotal','pIcms','vIcms','pIpi','vIpi']
 };
 function fail(msg){throw new Error('Schema local: '+msg);}
 function scalar(v,type,path){if(type==='s'&&typeof v!=='string')fail(path+' deve ser texto.');if(type==='b'&&typeof v!=='boolean')fail(path+' deve ser booleano.');if(type==='n'&&(typeof v!=='number'||!Number.isFinite(v)||v<0))fail(path+' deve ser número finito não negativo.');if(type==='n0'&&v!==null&&(typeof v!=='number'||!Number.isFinite(v)))fail(path+' deve ser número finito ou null.');if(type==='sn'&&!(typeof v==='string'||(typeof v==='number'&&Number.isFinite(v))))fail(path+' deve ser texto ou número.');}
 function validate(collection,payload){
  const schema=fields[collection];if(!schema)fail('coleção desconhecida '+collection+'.');
  if(!payload||typeof payload!=='object'||Array.isArray(payload))fail('payload deve ser mapa.');
  Object.keys(payload).forEach(function(key){if(!Object.prototype.hasOwnProperty.call(schema,key))fail('campo desconhecido '+collection+'.'+key+'.');});
  Object.keys(payload).forEach(function(key){const type=schema[key],value=payload[key],path=collection+'.'+key;
   if(type==='a'){
    if(!Array.isArray(value))fail(path+' deve ser lista.');
    value.forEach(function(row,index){if(!row||typeof row!=='object'||Array.isArray(row))fail(path+'['+index+'] deve ser mapa.');const allowed=itemFields[collection];Object.keys(row).forEach(function(k){if(allowed.indexOf(k)<0)fail('campo desconhecido '+path+'['+index+'].'+k+'.');});
     Object.keys(row).forEach(function(k){const v=row[k],p=path+'['+index+'].'+k;if(k==='saldo'){if(v!==null&&(typeof v!=='number'||!Number.isFinite(v)))fail(p+' deve ser número ou null.');}else if(['qtdPedida','qtdEntregue','qtd','vUnit','vTotal','pIcms','vIcms','pIpi','vIpi','saidas'].indexOf(k)>=0)scalar(v,'n',p);else scalar(v,'s',p);});
    });
   }else scalar(value,type,path);
  });
  if(['importacao_linhas','pedido_linhas','recebimento_linhas'].indexOf(collection)>=0&&!/^d_[0-9a-f]{32}$/.test(payload.parentId||''))fail('parentId inválido.');
  if(collection==='pagamentos_status'&&Object.prototype.hasOwnProperty.call(payload,'key')&&!/^d_[0-9a-f]{32}_p([1-9]|[1-5][0-9]|60)$/.test(payload.key))fail('key de parcela inválida.');
  if(collection==='vencimentos_custom'&&Object.prototype.hasOwnProperty.call(payload,'key')&&!/^d_[0-9a-f]{32}_p([1-9]|[1-5][0-9]|60)$/.test(payload.key))fail('key de parcela inválida.');
  if(collection==='vencimentos_custom'&&Object.prototype.hasOwnProperty.call(payload,'value')&&!/^\d{4}-\d{2}-\d{2}$/.test(payload.value))fail('vencimento deve usar YYYY-MM-DD.');
  return true;
 }
 root.PCPPayloadSchema=Object.freeze({validate:validate,collections:Object.freeze(Object.keys(fields)),itemFields:Object.freeze(itemFields)});
})(typeof globalThis!=='undefined'?globalThis:window);
