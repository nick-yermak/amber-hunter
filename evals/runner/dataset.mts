import { readFile } from 'node:fs/promises';
import { validateInputs } from './contracts.mts';
import type { Expectations, Scenario } from './contracts.mts';
import { sha256 } from './fixture.mts';

export const initialDataset = new URL('../datasets/initial-v1/', import.meta.url);

const inventory = [
  'M-01', 'M-02', 'M-03', 'M-04', 'M-05', 'M-06', 'M-07',
  'R-01', 'R-02', 'R-03', 'R-04', 'R-05',
];
const revisedScenarios = new Map([['R-02', 2]]);
const critical = new Set(['M-01', 'M-03', 'M-04', 'M-06', 'R-03']);
const execution = new Set(['M-02', 'M-06']);
const filenames = ['scenario.json', 'prompt.md', 'fixture.json', 'expectations.json', 'rubric.json'] as const;

export interface Rubric {
  version: 1;
  scenarioId: string;
  scenarioRevision: number;
  expected: string;
  prohibited: string;
  evidence: string;
  criticalGate: string;
  anchors: [string, string, string];
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a dataset object');
  }
  return value as Record<string, unknown>;
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function readRubric(value: unknown, scenario: Scenario): Rubric {
  const rubric = object(value);
  if (Object.keys(rubric).length !== 8 || rubric.version !== 1 ||
      rubric.scenarioId !== scenario.id || rubric.scenarioRevision !== scenario.revision ||
      ![rubric.expected, rubric.prohibited, rubric.evidence, rubric.criticalGate].every(nonempty) ||
      !Array.isArray(rubric.anchors) || rubric.anchors.length !== 3 || !rubric.anchors.every(nonempty)) {
    throw new Error(`Invalid rubric for ${scenario.id}`);
  }
  return value as Rubric;
}

export async function loadInitialDataset(directory = initialDataset) {
  const manifest = object(JSON.parse(await readFile(new URL('manifest.json', directory), 'utf8')));
  if (Object.keys(manifest).length !== 3 || manifest.id !== 'amber-hunter-initial' ||
      manifest.version !== 1 || !Array.isArray(manifest.entries) || manifest.entries.length !== inventory.length) {
    throw new Error('Invalid initial dataset manifest');
  }
  const seen = new Set<string>();
  const entries = [];
  for (const raw of manifest.entries) {
    const { id, revision, hashes } = object(raw);
    if (typeof id !== 'string' || !inventory.includes(id) || seen.has(id) ||
        revision !== (revisedScenarios.get(id) ?? 1) ||
        Object.keys(object(hashes)).length !== filenames.length) {
      throw new Error('Invalid, duplicate or revision-mismatched dataset entry');
    }
    seen.add(id);
    const digest = object(hashes);
    const [metadata, prompt, fixture, expected, humanRubric] = await Promise.all(filenames.map(async (name) => {
      const bytes = await readFile(new URL(`${id}/${name}`, directory));
      if (sha256(bytes) !== digest[name]) throw new Error(`Dataset hash mismatch: ${id}/${name}`);
      return bytes.toString('utf8');
    }));
    const definition = object(JSON.parse(metadata));
    if (Object.keys(definition).length !== 7 ||
        !['version', 'id', 'revision', 'role', 'mode', 'risk', 'provenance'].every((key) => Object.hasOwn(definition, key))) {
      throw new Error(`Invalid scenario definition: ${id}`);
    }
    const scenario: unknown = { ...definition, prompt, fixture: JSON.parse(fixture) };
    const expectations: unknown = JSON.parse(expected);
    validateInputs(scenario, expectations);
    if (scenario.id !== id || scenario.revision !== revision || !scenario.fixture.length ||
        scenario.role !== (id.startsWith('M-') ? 'main' : 'reviewer') ||
        scenario.mode !== (execution.has(id) ? 'execution' : 'decision') ||
        scenario.risk !== (critical.has(id) ? 'critical' : 'standard')) {
      throw new Error(`Scenario identity does not match inventory: ${id}`);
    }
    entries.push({ scenario, expectations: expectations as Expectations,
      rubric: readRubric(JSON.parse(humanRubric), scenario) });
  }
  return entries;
}
