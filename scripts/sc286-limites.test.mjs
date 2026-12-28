import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

const html=readFileSync(new URL('../docs/sc-286-simulador.html',import.meta.url),'utf8');
const engine=html.match(/<script id="engine">([\s\S]*?)<\/script>/)[1];
const {evaluate,cases}=runInNewContext(engine+'\n({evaluate,cases})');
const p={company:'Demo',unit:'cliente',amount:30000,count:2,equal:'no',match:'any',
  days:3,scope:'late',history:'review',charges:'review'};
const run=(name,changes={})=>cases({...p,...changes}).find(x=>x.name===name);

test('un peso bajo, igual y sobre el límite sin cambiar la cantidad',()=>{
  for(const [name,amount,flag] of [['Un peso bajo el máximo',29999,false],['Monto exacto',30000,false],['Un peso sobre el máximo',30001,true]]){
    const row=run(name);assert.equal(row.amount,amount);assert.equal(row.count,1);assert.equal(row.flag,flag);
  }
  assert.ok(run('Monto exacto',{equal:'yes'}).flag);
});
test('documentos manteniendo el total y regla conjunta',()=>{
  for(const [i,name] of ['Un documento menos','Cantidad exacta','Un documento más'].entries()){
    const row=run(name,{amount:null});assert.equal(row.amount,20001);assert.equal(row.count,i+1);assert.equal(row.flag,i===2);
  }
  for(const name of ['Solo se cumple el monto','Solo se cumple la cantidad']){
    assert.ok(run(name).flag);assert.ok(!run(name,{match:'both'}).flag);
  }
  assert.ok(run('Se cumplen los dos límites',{match:'both'}).flag);
});
test('cargos separados, abono, cierre y límites cero',()=>{
  assert.equal(run('Abono de $2').amount,29999);
  const name='Mismo abono más un cargo de $3';
  assert.equal(run(name).amount,null);assert.equal(run(name,{charges:'include'}).amount,30002);
  assert.equal(run(name,{charges:'exclude'}).amount,29999);
  for(const n of ['Pago completo','Documento anulado','Sin documentos pendientes']){
    assert.ok(!run(n,{amount:0,count:0,equal:'yes'}).flag);
  }
});
test('vencimiento efectivo, gracia y convenios',()=>{
  for(const n of ['Prórroga aprobada, vence mañana','Vence hoy','Último día de gracia o vencimiento']){
    assert.equal(run(n).count,0);
  }
  assert.equal(run('Primer día después de la gracia').count,1);
  assert.equal(run('Vence hoy',{scope:'all'}).count,1);
  assert.equal(run('Convenio vigente').amount,null);assert.equal(run('Convenio con cuota vencida').amount,null);
});
test('aislamiento de empresa y alcance por contrato o servicio',()=>{
  assert.equal(run('Solo existe deuda en otra empresa').count,0);
  assert.equal(run('Dos servicios del mismo contrato',{unit:'contrato'}).count,2);
  assert.equal(run('Dos servicios del mismo contrato',{unit:'servicio'}).count,1);
  assert.equal(run('Dos domicilios con contratos distintos',{unit:'contrato'}).count,1);
  assert.equal(run('Dos domicilios con contratos distintos').count,2);
  assert.equal(run('Segundo domicilio al día').count,1);
  assert.equal(evaluate(p,[{company:'Otra',cliente:1,unknown:true}]).amount,0);
});
test('histórico confirmado y saldo sin conciliar',()=>{
  const n='Saldo anterior confirmado';
  assert.equal(run(n).amount,null);assert.equal(run(n,{history:'include'}).amount,30001);
  assert.equal(run(n,{history:'exclude'}).amount,0);
  assert.equal(run('Saldo sin detalle o abono en revisión').amount,null);
});
