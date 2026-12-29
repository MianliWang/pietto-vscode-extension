import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import Ajv from 'ajv';
import {root} from './editor';

function schema(name: string) {
  return new Ajv().compile(JSON.parse(readFileSync(path.join(root, 'schemas', name + '.schema.json'), 'utf8')));
}

test('request schema respects grouping, single-line items and unrelated request files', () => {
  const valid = schema('request');
  const request = {format: 'pietto.request.v1', module: 'orders.pietto', model: 'orders', measures: ['revenue']};
  assert.ok(valid(request));
  assert.ok(valid({...request, dimensions: ['customer.nation'], having: ['revenue > 0'], limit: null}));
  assert.ok(valid({format: 'other', http: 'POST'}));
  for (const change of [
    {measures: []}, {measures: ['  ']}, {having: ['revenue > 0']}, {where: ['x\ny']},
    {order_by: [null]}, {limit: 1.5}, {model: 'bad name'}, {module: 'a\\b'}, {extra: 0}, {format: 'pietto.request.v2'},
  ]) assert.equal(valid({...request, ...change}), false, JSON.stringify(change));
});

test('contract schema checks nested bindings without pinning releases or claiming unrelated files', () => {
  const valid = schema('contract');
  const field = {ordinal: 0, name: 'id', column: 'oid', representation: {
    storage: {kind: 'pg_int8'}, nullable: false, domain: {kind: 'int_range', min: '1', max: '12'},
  }};
  const source = {
    selector: {module: 'a.pietto', kind: 'source', name: 'orders'}, relation: {namespace: 'public', name: 'orders'},
    scan: 'relation_rows', fields: [field], premises: [{key: 'row_domain_matches', scope: 'source', value: true}],
  };
  const contract = {
    format: 'pietto.emission-contract.v1', target: {family: 'postgres', release: '18.7'}, sources: [source], environment: [],
  };
  assert.ok(valid({version: 4, namespace: 'other'}));
  assert.ok(valid(contract));
  assert.equal(valid({...contract, target: {family: 'postgres'}}), false);
  assert.equal(valid({...contract, environment: [{key: 'encoding'}]}), false);
  for (const change of [
    {selector: {...source.selector, kind: 'table'}}, {relation: {name: 'orders'}}, {scan: 'other'},
    {fields: [{...field, ordinal: -1}]}, {fields: [{...field, representation: {...field.representation, nullable: 1}}]},
  ]) assert.equal(valid({...contract, sources: [{...source, ...change}]}), false, JSON.stringify(change));
});
