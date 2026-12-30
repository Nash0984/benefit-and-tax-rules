// Runs one rule with the engine on the rule files in this checkout. `npm ci` first, then `node examples/engine.mjs`.
import { fileURLToPath } from 'node:url';
import { RuleBook } from '../rule-engine/rule-book.js';
import { readCatalogs, readRuleFiles } from '../rule-lookup/rule-library.js';

const ID = 'snap-abawd-medically-unfit-exception';
const FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };

export function runEngineExample({ on = '2026-12-30' } = {}) {
  const records = readRuleFiles().map(({ rule }) => rule);
  const book = new RuleBook(records, { jurisdictionHierarchy: readCatalogs().jurisdictionHierarchy });
  return { value: book.value(ID, FACTS, on), explanation: book.explain(ID, on) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(JSON.stringify(runEngineExample(), null, 2));
}
