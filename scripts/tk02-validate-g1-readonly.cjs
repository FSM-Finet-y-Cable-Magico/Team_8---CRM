'use strict';
// Read-only probe using the configured CRM->G1 client. Outputs no URLs, keys,
// serials, MACs, warehouse names or customer assignments. No credentials are saved.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ConfigService } = require('@nestjs/config');
const { HttpG1InventoryClient } = require('../backend/dist/g1-integration/http-g1-inventory.client');
const { projectStock, projectEquipmentType, projectUnit } = require('../backend/dist/g1-integration/g1-projection');
const args = process.argv.slice(2);
const arg = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const source = arg('--env-file');
const values = source ? require('dotenv').parse(fs.readFileSync(source)) : process.env;
const company = Number(arg('--company') || 1);
const knownSerial = arg('--serial') || values.G1_SMOKE_SERIAL;
const config = Object.fromEntries(['G1_INTEGRATION_ENABLED', 'G1_API_URL', 'G1_API_KEY', 'G1_REQUEST_TIMEOUT_MS'].map(key => [key, values[key]]));
const client = new HttpG1InventoryClient(new ConfigService(config));
const report = { timestamp: new Date().toISOString(), mode: 'REAL_UPSTREAM_READ_ONLY', company,
  crmBase: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim(),
  configured: client.configured(), operations: [] };
async function probe(operation, work, project) {
  try {
    const response = await work();
    const rows = Array.isArray(response.data) ? response.data : [response.data];
    const projected = rows.map(row => project(row, company));
    if (projected.some(row => row === null)) throw { code: 'INVALID_PROJECTION', status: response.status };
    report.operations.push({ operation, status: response.status, result: 'PASS', count: rows.length,
      fields: [...new Set(projected.flatMap(row => Object.keys(row)))].sort() });
    return true;
  } catch (error) {
    report.operations.push({ operation, status: error.status ?? null, result: 'FAIL', code: error.code || 'REQUEST_FAILED' });
    return false;
  }
}
async function main() {
  if (!report.configured) { report.result = 'CONFIGURATION_UNAVAILABLE'; return; }
  const ok = await probe('catalog', () => client.getEquipmentTypes({ idEmpresa: company, activo: true }), projectEquipmentType);
  if (!ok && [401, 403].includes(report.operations[0].status)) { report.result = 'UPSTREAM_VALIDATION_PENDING'; return; }
  await probe('stock', () => client.getStock({ idEmpresa: company }), projectStock);
  if (knownSerial) await probe('known-unit', () => client.getUnitBySerial(knownSerial, company), projectUnit);
  else report.operations.push({ operation: 'known-unit', result: 'PENDING_KNOWN_SERIAL' });
  await probe('missing-unit', () => client.getUnitBySerial('TK02-NONEXISTENT-QA-SERIAL', company), projectUnit);
  const missing = report.operations.find(row => row.operation === 'missing-unit');
  if (missing.status === 404) missing.result = ok ? 'EXPECTED_NOT_FOUND' : 'ROUTE_NOT_VERIFIED';
  report.result = report.operations.every(row => ['PASS', 'EXPECTED_NOT_FOUND'].includes(row.result)) ? 'PASS' : 'PARTIAL_VALIDATION';
}
main().catch(() => { report.result = 'VALIDATION_FAILED'; }).finally(() => {
  const output = arg('--output');
  if (output) { fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n'); }
  console.log(JSON.stringify(report, null, 2));
  if (report.result !== 'PASS') process.exitCode = 2;
});
