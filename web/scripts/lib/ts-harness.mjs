/**
 * Tiny TypeScript test harness for web/ smokes (no network, no Stripe, no Neon).
 *
 * Transpiles web/**.ts(x) on the fly with the repo's own `typescript`
 * (web/node_modules) and runs it with module mocks: `stripe`, `next/server`,
 * `next/image`, `next/link`, `@neondatabase/serverless`. Each createHarness()
 * call has its own module registry, so module-level caches never leak between
 * scenarios. This file is not named smoke-*.mjs, so CI does not run it directly.
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const webRoot = path.resolve(here, '..', '..');
const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const ts = requireFromWeb('typescript');

const EXTS = ['', '.ts', '.tsx', '.json', '/index.ts', '/index.tsx'];

function resolveFile(base) {
  for (const ext of EXTS) {
    const f = base + ext;
    if (fs.existsSync(f) && fs.statSync(f).isFile()) return f;
  }
  return null;
}

export function createHarness({ mocks = {}, transform = null } = {}) {
  const registry = new Map();

  function load(file) {
    if (registry.has(file)) return registry.get(file).exports;
    const mod = { exports: {} };
    registry.set(file, mod);
    let raw = fs.readFileSync(file, 'utf8');
    // Mutation hook: lets a test strip a guard from one module's source.
    if (transform) raw = transform(path.relative(webRoot, file), raw);
    if (file.endsWith('.json')) {
      mod.exports = JSON.parse(raw);
      return mod.exports;
    }
    const out = ts.transpileModule(raw, {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
        resolveJsonModule: true
      }
    }).outputText;
    const dir = path.dirname(file);
    const localRequire = (spec) => req(spec, dir);
    const fn = vm.runInThisContext(
      `(function (exports, require, module, __filename, __dirname) {${out}\n})`,
      { filename: file }
    );
    fn.call(mod.exports, mod.exports, localRequire, mod, file, dir);
    return mod.exports;
  }

  function req(spec, fromDir) {
    if (Object.prototype.hasOwnProperty.call(mocks, spec)) return mocks[spec];
    if (spec.startsWith('@/')) {
      const f = resolveFile(path.join(webRoot, spec.slice(2)));
      if (!f) throw new Error(`harness: cannot resolve ${spec}`);
      return load(f);
    }
    if (spec.startsWith('.')) {
      const f = resolveFile(path.resolve(fromDir, spec));
      if (!f) throw new Error(`harness: cannot resolve ${spec} from ${fromDir}`);
      return load(f);
    }
    return requireFromWeb(spec);
  }

  return {
    /** Load a web-relative module, e.g. load('app/api/webhook/route.ts'). */
    load(rel) {
      const f = resolveFile(path.join(webRoot, rel));
      if (!f) throw new Error(`harness: no such module ${rel}`);
      return load(f);
    }
  };
}

/** Minimal NextResponse/NextRequest stand-ins. */
export const nextServerMock = {
  NextResponse: {
    json(body, init = {}) {
      return { status: init.status ?? 200, body, headers: init.headers || {} };
    }
  }
};

export function makeRequest({ json, text, headers = {}, query = {} } = {}) {
  return {
    async json() {
      if (json === undefined) throw new Error('no body');
      return json;
    },
    async text() {
      return text ?? (json === undefined ? '' : JSON.stringify(json));
    },
    headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
    nextUrl: { searchParams: new URLSearchParams(query) }
  };
}

/**
 * Fake Stripe SDK. `calls` records every method name so tests can prove that a
 * path did (or did not) read/write. Objects are plain data owned by the test.
 */
export function makeFakeStripe({
  sessions = {},
  subscriptions = {},
  searchResults = [],
  validSignature = 'good'
} = {}) {
  const calls = [];
  const api = {
    checkout: {
      sessions: {
        async retrieve(id) {
          calls.push('checkout.sessions.retrieve');
          if (!sessions[id]) throw new Error(`No such checkout.session: ${id} (provider detail)`);
          return sessions[id];
        },
        async create() {
          calls.push('checkout.sessions.create');
          return { id: 'cs_fake', url: 'https://example.invalid/pay', livemode: false };
        }
      }
    },
    subscriptions: {
      async retrieve(id) {
        calls.push('subscriptions.retrieve');
        if (!subscriptions[id]) throw new Error(`No such subscription: ${id}`);
        return subscriptions[id];
      },
      async update(id, data) {
        calls.push('subscriptions.update');
        subscriptions[id] = { ...subscriptions[id], metadata: data.metadata };
        return subscriptions[id];
      },
      async search() {
        calls.push('subscriptions.search');
        return { data: searchResults };
      }
    },
    customers: {
      async update() {
        calls.push('customers.update');
        return {};
      }
    },
    billingPortal: {
      sessions: {
        async create() {
          calls.push('billingPortal.sessions.create');
          return { url: 'https://example.invalid/portal' };
        }
      }
    },
    webhooks: {
      constructEvent(body, signature) {
        calls.push('webhooks.constructEvent');
        if (signature !== validSignature) throw new Error('bad signature');
        return JSON.parse(body);
      }
    }
  };
  function Stripe() {
    return api;
  }
  return { calls, module: { __esModule: true, default: Stripe } };
}

/**
 * In-memory stand-in for the Neon tagged-template client. It understands only the
 * statements licenses.ts / db.ts issue, and mirrors their conflict rules.
 * `sourceColumn` toggles whether the optional licenses.source column "exists".
 */
export function makeFakeNeon({ sourceColumn = false, rows = [] } = {}) {
  const table = rows; // array of row objects keyed by column name
  const statements = [];
  function sql(strings, ...vals) {
    const text = strings.join('?');
    statements.push({ text, vals });
    if (/information_schema\.columns/.test(text)) {
      return Promise.resolve(sourceColumn ? [{ present: 1 }] : []);
    }
    if (/^\s*INSERT INTO licenses/.test(text)) {
      const cols = text
        .slice(text.indexOf('(') + 1, text.indexOf(')'))
        .split(',')
        .map((c) => c.trim());
      const incoming = Object.fromEntries(cols.map((c, i) => [c, vals[i]]));
      const existing = table.find((r) => r.license_key === incoming.license_key);
      if (!existing) {
        const row = { ...incoming };
        table.push(row);
        return Promise.resolve([{ ...row }]);
      }
      const keep = (n, o) => (n === null || n === undefined ? o : n);
      existing.email = keep(incoming.email, existing.email);
      existing.stripe_customer_id = keep(incoming.stripe_customer_id, existing.stripe_customer_id);
      existing.stripe_subscription_id = keep(
        incoming.stripe_subscription_id,
        existing.stripe_subscription_id
      );
      existing.status = incoming.status;
      existing.current_period_end = incoming.current_period_end;
      if ('source' in incoming) {
        existing.source =
          existing.source === 'comp' ? 'comp' : keep(incoming.source, existing.source);
      }
      existing.updated_at = incoming.updated_at;
      return Promise.resolve([{ ...existing }]);
    }
    if (/SELECT \* FROM licenses/.test(text)) {
      const where = vals[0];
      const hit = /WHERE license_key/.test(text)
        ? table.find((r) => r.license_key === where)
        : table.find((r) => r.stripe_subscription_id === where);
      return Promise.resolve(hit ? [{ ...hit }] : []);
    }
    return Promise.resolve([]); // CREATE TABLE / INDEX bootstrap
  }
  return {
    rows: table,
    statements,
    module: { neon: () => sql }
  };
}

/** Run fn with env overrides (undefined deletes), restoring afterwards. */
export async function withEnv(overrides, fn) {
  const saved = {};
  for (const k of Object.keys(overrides)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
