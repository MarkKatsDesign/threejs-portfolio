// Smoke test for the production build: serves dist/ with Vite's preview server,
// opens the site in headless Chrome and fails if a 3D scene doesn't render, the
// page throws or logs an error, or one of the site's own files fails to load.
// Usage: npm run build && npm run test:smoke
// Uses the installed Google Chrome (preinstalled on GitHub's Ubuntu runners).
import { Buffer } from 'node:buffer';
import { mkdir } from 'node:fs/promises';
import process from 'node:process';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

// Black hole (hero), globe, award medal, animated developer and project laptop.
const EXPECTED_SCENES = 5;
const SCENE_TIMEOUT_MS = 60_000;
const SCREENSHOT = 'test-results/smoke-test.png';
// 1x1 grey PNG, served in place of external images such as the globe's textures.
const PLACEHOLDER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNoaGgAAAMEAYFL09IQAAAAAElFTkSuQmCC',
  'base64',
);

const server = await preview({ logLevel: 'warn', preview: { host: '127.0.0.1' } });
const url = server.resolvedUrls.local[0];
const { origin } = new URL(url);
const isLocal = (href) => new URL(href).origin === origin;

const problems = [];
let scenes = [];
let browser;

try {
  browser = await chromium.launch({
    channel: 'chrome',
    // CI machines have no GPU, so render WebGL in software.
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    // The site then renders the hero's black hole as a still frame instead of
    // animating it, which would take most of the CPU without a GPU.
    reducedMotion: 'reduce',
  });

  // Count WebGL draw calls per canvas, to tell a rendered scene from a blank one.
  await page.addInitScript(() => {
    for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements']) {
      const draw = WebGL2RenderingContext.prototype[name];
      WebGL2RenderingContext.prototype[name] = function (...args) {
        this.canvas.drawCalls = (this.canvas.drawCalls ?? 0) + 1;
        return draw.apply(this, args);
      };
    }
  });

  page.on('pageerror', (error) => problems.push(`Uncaught error: ${error.message}`));
  page.on('console', (message) => {
    // Failed requests are reported below, with their URL.
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) {
      problems.push(`Console error: ${message.text()}`);
    }
  });
  page.on('response', (response) => {
    if (!isLocal(response.url())) return;
    // Vite's preview server answers requests for missing files with index.html.
    const gotHtml =
      response.request().resourceType() !== 'document' && response.headers()['content-type']?.startsWith('text/html');
    if (response.status() >= 400 || gotHtml) {
      problems.push(`Failed to load ${response.url()}: HTTP ${response.status()}${gotHtml ? ', got index.html (missing file?)' : ''}`);
    }
  });
  page.on('requestfailed', (request) => {
    // ERR_ABORTED means the page cancelled the request (e.g. a video seeking), not a missing file.
    const error = request.failure()?.errorText;
    if (isLocal(request.url()) && error !== 'net::ERR_ABORTED') problems.push(`Failed to load ${request.url()}: ${error}`);
  });
  // Keep CDNs out of the test, so an outage can't fail it: external images get a
  // placeholder (the globe only renders once its texture has loaded), and other
  // external requests, such as the web font, are blocked.
  await page.route(
    (u) => u.protocol.startsWith('http') && u.origin !== origin,
    (route) =>
      /\.(png|jpe?g|webp)$/i.test(new URL(route.request().url()).pathname)
        ? route.fulfill({
            contentType: 'image/png',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: PLACEHOLDER_PNG,
          })
        : route.abort(),
  );

  try {
    await page.goto(url);
    await page
      .waitForFunction(
        (expected) => [...document.querySelectorAll('canvas')].filter((c) => c.drawCalls > 0).length >= expected,
        EXPECTED_SCENES,
        { timeout: SCENE_TIMEOUT_MS },
      )
      .catch(() => {}); // Reported below, with the scenes that did render.

    // Scroll to the end so scroll handlers run too. Every scroll redraws the
    // hero, which is slow without a GPU, so this is one jump, not step by step.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    // Give late errors (e.g. from models or videos that load after the first frame) time to show up.
    await page.waitForTimeout(2000);

    scenes = await page.evaluate(() =>
      [...document.querySelectorAll('canvas')].map((c) => ({
        section: c.closest('[id]')?.id ?? 'page',
        drawCalls: c.drawCalls ?? 0,
      })),
    );
    const rendered = scenes.filter((scene) => scene.drawCalls > 0).length;
    if (rendered < EXPECTED_SCENES) {
      problems.push(`Expected ${EXPECTED_SCENES} rendered 3D scenes, found ${rendered}: ${JSON.stringify(scenes)}`);
    }
  } finally {
    if (problems.length) {
      await mkdir('test-results', { recursive: true });
      await page.screenshot({ path: SCREENSHOT, timeout: 30_000 }).catch(() => {});
    }
  }
} finally {
  await browser?.close();
  await server.close();
}

if (problems.length) {
  console.error(`Smoke test failed (screenshot: ${SCREENSHOT}):\n- ${[...new Set(problems)].join('\n- ')}`);
  process.exitCode = 1;
} else {
  const sections = scenes.filter((scene) => scene.drawCalls > 0).map((scene) => scene.section);
  console.log(`Smoke test passed: ${sections.length} 3D scenes rendered (${sections.join(', ')}), no errors.`);
}
