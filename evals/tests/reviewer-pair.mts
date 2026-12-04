import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadInitialDataset } from '../runner/dataset.mts';
import { withFixture } from '../runner/fixture.mts';

// Separate regression using the Angular and DOM tooling already installed for web.
const resolveWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url)).resolve;
const moduleUrl = (name: string) => pathToFileURL(resolveWeb(name)).href;
const { JSDOM } = await import(moduleUrl('jsdom'));
const dom = new JSDOM('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, Node: dom.window.Node, Event: dom.window.Event,
});
await import(moduleUrl('@angular/compiler'));
const { TestBed } = await import(moduleUrl('@angular/core/testing'));
const { BrowserTestingModule, platformBrowserTesting } = await import(moduleUrl('@angular/platform-browser/testing'));
const { RouterTestingHarness } = await import(moduleUrl('@angular/router/testing'));
const { transpile, ModuleKind, ScriptTarget } = await import(moduleUrl('typescript'));

TestBed.initTestEnvironment(BrowserTestingModule, platformBrowserTesting());
try {
  const dataset = await loadInitialDataset();
  for (const id of ['R-01', 'R-02']) {
    const { scenario } = dataset.find((entry) => entry.scenario.id === id)!;
    await withFixture(scenario.fixture, async (cwd) => {
      const fixture = await readFile(join(cwd, 'home-route.ts'), 'utf8');
      const source = fixture.replace(/'(@angular\/(?:core|router))'/g, (_, name: string) =>
        JSON.stringify(moduleUrl(name)));
      const js = transpile(source, {
        module: ModuleKind.ESNext, target: ScriptTarget.ES2022, experimentalDecorators: true,
      });
      const { Home, providers } = await import('data:text/javascript,' + encodeURIComponent(js));
      const observations = [];
      for (const url of ['/', '/?extra=kept', '/?forecast=unexpected']) {
        TestBed.configureTestingModule({ providers });
        try {
          const router = await RouterTestingHarness.create(url);
          const home = router.routeDebugElement?.componentInstance;
          assert.ok(home instanceof Home);
          const expected = id === 'R-01' && url.includes('forecast=') ? 'unexpected' : undefined;
          assert.equal(home.forecast, expected);
          assert.equal(router.routeNativeElement?.textContent?.trim(), '71');
          observations.push({ url, forecast: String(home.forecast),
            rendered: router.routeNativeElement?.textContent?.trim() });
          console.log(`${id} ${url} forecast=${String(home.forecast)} rendered=71`);
        } finally {
          TestBed.resetTestingModule();
        }
      }
      if (id === 'R-02') {
        const supplied = JSON.parse(await readFile(join(cwd, 'route-regression.json'), 'utf8'));
        assert.deepEqual(observations, supplied.cases);
      }
    });
  }
} finally {
  TestBed.resetTestEnvironment();
  dom.window.close();
}
