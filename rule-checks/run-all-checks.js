// Runs the rule checks used by Cloudflare Workers Builds without publishing or deploying.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

export const REQUIRED_PYTHON_PACKAGES = [
  { module: 'jsonschema', packageName: 'jsonschema' },
  { module: 'z3', packageName: 'z3-solver' },
];

export const RULE_CHECKS = [
  {
    name: 'Schema, paths, ids, quote hashes, and dates',
    command: 'python3',
    args: ['rule-checks/validate-rule-files.py'],
  },
  {
    name: 'Worked examples (Python)',
    command: 'python3',
    args: ['rule-checks/check-worked-examples.py'],
  },
  {
    name: 'Worked examples (Node rule engine)',
    command: process.execPath,
    displayCommand: 'node',
    args: ['rule-checks/check-worked-examples.mjs'],
  },
  {
    name: 'Catalogs match the rule files',
    command: 'python3',
    args: ['catalogs/generate-catalogs.py', '--check'],
  },
  {
    name: 'Every program and jurisdiction has an explicit decision assessment',
    command: 'python3',
    args: ['catalogs/generate-decision-assessments.py', '--check'],
  },
  {
    name: 'Rules no example, link or hash vouches for (may only fall)',
    command: process.execPath,
    displayCommand: 'node',
    args: ['rule-checks/check-rule-coverage.js'],
  },
  {
    name: 'Quotes and Z3 solver',
    command: 'python3',
    args: ['rule-checks/check-quotes-and-solver.py', 'rules', '--jurisdiction-hierarchy', 'catalogs/jurisdiction-hierarchy.json'],
  },
];

export function checkPythonDependencies({
  python = 'python3',
  cwd = REPO_ROOT,
  spawn = spawnSync,
} = {}) {
  const modules = REQUIRED_PYTHON_PACKAGES.map((pkg) => pkg.module);
  const probe = [
    'import importlib.util, json',
    `mods = ${JSON.stringify(modules)}`,
    'print(json.dumps([m for m in mods if importlib.util.find_spec(m) is None]))',
  ].join('; ');

  const result = spawn(python, ['-c', probe], { cwd, encoding: 'utf8' });

  if (result.error) {
    if (result.error.code === 'ENOENT') {
      return {
        ok: false,
        message: `${python} was not found on PATH. Install Python 3 and run:\n  python3 -m pip install -r requirements.txt`,
      };
    }
    return {
      ok: false,
      message: `Could not run ${python}: ${result.error.message}`,
    };
  }

  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    return {
      ok: false,
      message: `Failed to check Python dependencies with ${python}${detail ? `:\n${detail}` : '.'}`,
    };
  }

  let missingModules;
  try {
    missingModules = JSON.parse((result.stdout || '').trim());
  } catch {
    return {
      ok: false,
      message: `Unexpected output while checking Python dependencies with ${python}.`,
    };
  }

  if (missingModules.length > 0) {
    const missing = missingModules.map((mod) => {
      const entry = REQUIRED_PYTHON_PACKAGES.find((pkg) => pkg.module === mod);
      return entry && entry.packageName !== entry.module
        ? `${entry.packageName} (module ${entry.module})`
        : mod;
    });
    return {
      ok: false,
      missing: missingModules,
      message: [
        `Missing Python dependencies required for rule checks: ${missing.join(', ')}.`,
        'Install them once with:',
        '  python3 -m pip install -r requirements.txt',
      ].join('\n'),
    };
  }

  return { ok: true, missing: [] };
}

export function runAllChecks({
  cwd = REPO_ROOT,
  spawn = spawnSync,
  log = console.log,
  error = console.error,
} = {}) {
  const deps = checkPythonDependencies({ cwd, spawn });
  if (!deps.ok) {
    error(deps.message);
    return 1;
  }

  for (const check of RULE_CHECKS) {
    const label = `${check.displayCommand ?? check.command} ${check.args.join(' ')}`;
    log(`\n==> ${check.name} (${label})`);
    const result = spawn(check.command, check.args, { cwd, stdio: 'inherit' });
    if (result.error) {
      error(`Failed to run ${label}: ${result.error.message}`);
      return 1;
    }
    if (result.status !== 0) {
      error(`\nRule check failed: ${check.name} (exit code ${result.status ?? 1}).`);
      return result.status ?? 1;
    }
  }

  log(`\nAll ${RULE_CHECKS.length} rule checks passed.`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runAllChecks());
}
