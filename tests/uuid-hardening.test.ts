import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { generateUUID } from '../src/tool.ts';
import '../src/main.ts';
import edgeWorker from '../public/_worker.js';

const V4_CANONICAL =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Rule 9: no anti-ad promises in site copy or metadata. */
const FORBIDDEN_AD_CLAIMS: RegExp[] = [
  /\bzero[\s-]*ads\b/i,
  /\bnever[\s-]*ads\b/i,
  /\bad[\s-]*free\b/i,
  /\bno[\s-]*ads\b/i,
  /\bfree[\s-]*forever\b/i,
  /\bad[\s-]*heavy\b/i,
  /\bwithout[\s-]*ads\b/i,
  /\banti[\s-]*ads?\b/i,
  /\bno[\s-]*advertis(?:e|ing|ements)\b/i,
];

const BULK_CAP = 100;

interface AssetEnv {
  ASSETS: {
    fetch: (request: Request) => Promise<Response>;
  };
}

const worker = edgeWorker as {
  fetch: (request: Request, env: AssetEnv) => Promise<Response>;
};

function repoRoot(): string {
  return resolve(__dirname, '..');
}

function readRepo(relativePath: string): string {
  return readFileSync(resolve(repoRoot(), relativePath), 'utf-8');
}

function listHtmlFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) files.push(...listHtmlFiles(full));
    else if (entry.name.endsWith('.html')) files.push(full);
  }
  return files;
}

function assertCanonicalV4(uuid: string): void {
  expect(uuid).toMatch(V4_CANONICAL);
  expect(uuid).toBe(uuid.toLowerCase());
  expect(uuid).toHaveLength(36);
  expect(uuid[8]).toBe('-');
  expect(uuid[13]).toBe('-');
  expect(uuid[18]).toBe('-');
  expect(uuid[23]).toBe('-');
  expect(uuid.startsWith('{')).toBe(false);
  expect(uuid.startsWith('urn:')).toBe(false);

  const hex = uuid.replace(/-/g, '');
  expect(hex).toHaveLength(32);
  const version = Number.parseInt(hex.slice(12, 14), 16);
  const variant = Number.parseInt(hex.slice(16, 18), 16);
  expect(version >> 4).toBe(0x4);
  expect(variant & 0b1100_0000).toBe(0b1000_0000);
}

function withRandomUuidHidden<T>(bytes: Uint8Array, run: () => T): T {
  const cryptoObj = globalThis.crypto;
  const ownRandom = Object.getOwnPropertyDescriptor(cryptoObj, 'randomUUID');
  const originalGetRandomValues = cryptoObj.getRandomValues.bind(cryptoObj);
  Object.defineProperty(cryptoObj, 'randomUUID', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  cryptoObj.getRandomValues = ((array: Uint8Array) => {
    array.set(bytes.subarray(0, array.length));
    return array;
  }) as typeof cryptoObj.getRandomValues;

  try {
    return run();
  } finally {
    if (ownRandom) Object.defineProperty(cryptoObj, 'randomUUID', ownRandom);
    else delete (cryptoObj as { randomUUID?: unknown }).randomUUID;
    cryptoObj.getRandomValues = originalGetRandomValues;
  }
}

function assetEnv(): { env: AssetEnv; forwarded: () => number } {
  let hits = 0;
  return {
    forwarded: () => hits,
    env: {
      ASSETS: {
        fetch: async () => {
          hits += 1;
          return new Response('asset-page', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        },
      },
    },
  };
}

async function cliUuids(n: string | null, ua = 'curl/8.0.0'): Promise<string[]> {
  const url = new URL('https://uuidgen.othrys.be/');
  if (n !== null) url.searchParams.set('n', n);
  const assets = assetEnv();
  const response = await worker.fetch(new Request(url, { headers: { 'user-agent': ua } }), assets.env);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(assets.forwarded()).toBe(0);
  const body = await response.text();
  expect(body.endsWith('\n')).toBe(true);
  expect(body.includes('\r')).toBe(false);
  expect(body.includes('<')).toBe(false);
  const payload = body.slice(0, -1);
  const lines = payload === '' ? [] : payload.split('\n');
  for (const line of lines) assertCanonicalV4(line);
  expect(new Set(lines).size).toBe(lines.length);
  return lines;
}

describe('RFC 4122 v4 bit invariants', () => {
  it('emits the canonical lowercase hyphenated form from crypto.randomUUID', () => {
    for (let i = 0; i < 64; i += 1) assertCanonicalV4(generateUUID());
  });

  it('keeps version and variant bits fixed across a larger sample', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 256; i += 1) {
      const uuid = generateUUID();
      assertCanonicalV4(uuid);
      seen.add(uuid);
    }
    expect(seen.size).toBe(256);
  });

  it('does not draw entropy from Math.random', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      assertCanonicalV4(generateUUID());
      expect(random).not.toHaveBeenCalled();
    } finally {
      random.mockRestore();
    }
  });

  it('forces version 4 and RFC 4122 variant when randomUUID is missing', () => {
    const zeros = new Uint8Array(16);
    const ones = new Uint8Array(16).fill(0xff);
    const patterned = Uint8Array.from({ length: 16 }, (_, index) => index + 1);

    expect(withRandomUuidHidden(zeros, () => generateUUID())).toBe(
      '00000000-0000-4000-8000-000000000000',
    );
    expect(withRandomUuidHidden(ones, () => generateUUID())).toBe(
      'ffffffff-ffff-4fff-bfff-ffffffffffff',
    );
    expect(withRandomUuidHidden(patterned, () => generateUUID())).toBe(
      '01020304-0506-4708-890a-0b0c0d0e0f10',
    );
  });

  it('formats fallback bytes as lowercase 8-4-4-4-12 text without braces or a URN prefix', () => {
    const uuid = withRandomUuidHidden(new Uint8Array(16).fill(0xab), () => generateUUID());
    assertCanonicalV4(uuid);
    // 0xab is already 0b10xxxxxx, so the variant mask keeps the byte and only forces version 4.
    expect(uuid).toBe('abababab-abab-4bab-abab-abababababab');
    expect(uuid.includes('{')).toBe(false);
    expect(uuid.includes('}')).toBe(false);
    expect(uuid.toUpperCase()).not.toBe(uuid);
  });
});

describe('bulk generation bounds, uniqueness, and count edges', () => {
  const cases: Array<[string | null, number]> = [
    [null, 1],
    ['0', 1],
    ['-0', 1],
    ['-1', 1],
    ['-100000', 1],
    ['1', 1],
    ['2', 2],
    ['50', 50],
    ['100', BULK_CAP],
    ['101', BULK_CAP],
    ['999999', BULK_CAP],
    ['1000000', BULK_CAP],
    ['000100', BULK_CAP],
    ['100.9', BULK_CAP],
    ['1.9', 1],
    ['1e2', 1],
    [' 12', 12],
    ['+7', 7],
    ['08', 8],
    ['0x10', 16],
    ['', 1],
    ['   ', 1],
    ['foo', 1],
    ['NaN', 1],
    ['Infinity', 1],
    ['+', 1],
    ['--2', 1],
    ['１', 1],
    ['١', 1],
    ['<script>alert(1)</script>', 1],
    ['1\n99', 1],
    ['uuid', 1],
  ];

  it.each(cases)('clamps n=%j to %i canonical UUIDs', async (n, expected) => {
    const started = performance.now();
    const lines = await cliUuids(n);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(lines).toHaveLength(expected);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(lines.length).toBeLessThanOrEqual(BULK_CAP);
  });

  it('uses the first n when the query repeats the parameter', async () => {
    const assets = assetEnv();
    const response = await worker.fetch(
      new Request('https://uuidgen.othrys.be/?n=4&n=80', { headers: { 'user-agent': 'curl/8.0.0' } }),
      assets.env,
    );
    const body = await response.text();
    const lines = body.slice(0, -1).split('\n');
    expect(lines).toHaveLength(4);
    for (const line of lines) assertCanonicalV4(line);
  });

  it('accepts curl, wget, and httpie regardless of user-agent case', async () => {
    for (const ua of ['curl/8.5.0', 'CURL/8.0', 'wget/1.21', 'Wget/1.21.4', 'httpie/3.2.0']) {
      const lines = await cliUuids('3', ua);
      expect(lines).toHaveLength(3);
    }
  });

  it('does not mint a bulk body for browsers, empty agents, or non-root paths', async () => {
    const probes = [
      new Request('https://uuidgen.othrys.be/?n=40', { headers: { 'user-agent': 'Mozilla/5.0' } }),
      new Request('https://uuidgen.othrys.be/?n=40'),
      new Request('https://uuidgen.othrys.be/index.html?n=40', { headers: { 'user-agent': 'curl/8.0.0' } }),
      new Request('https://uuidgen.othrys.be/tools/?n=40', { headers: { 'user-agent': 'wget/1.21' } }),
    ];
    for (const request of probes) {
      const assets = assetEnv();
      const response = await worker.fetch(request, assets.env);
      expect(assets.forwarded()).toBe(1);
      expect(await response.text()).toBe('asset-page');
      expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    }
  });

  it('keeps the plain-text body ASCII and free of the raw count payload', async () => {
    const lines = await cliUuids('café <script>alert(1)</script> \u0000');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^[\x20-\x7e]+$/);
  });
});

describe('static WCAG, SEO, and Rule 9 metadata', () => {
  const htmlFiles = listHtmlFiles(repoRoot());

  it('finds the homepage and the tool pages', () => {
    const relative = htmlFiles.map((file) => file.slice(repoRoot().length).replace(/\\/g, '/'));
    expect(relative).toContain('/index.html');
    expect(relative.some((file) => file.endsWith('/tools/index.html'))).toBe(true);
  });

  it('gives every HTML document a language, a title, a description, and zoomable viewport', () => {
    expect(htmlFiles.length).toBeGreaterThan(0);
    for (const file of htmlFiles) {
      const html = readFileSync(file, 'utf-8');
      expect(html, file).toMatch(/<html[^>]*\blang="en"/i);
      const titles = [...html.matchAll(/<title>([^<]*)<\/title>/gi)].map((match) => match[1].trim());
      expect(titles, file).toHaveLength(1);
      expect(titles[0].length, file).toBeGreaterThan(0);
      expect(html, file).toMatch(/<meta\s+name="description"\s+content="[^"]+"/i);
      expect(html, file).toMatch(/<meta\s+name="viewport"[^>]*width=device-width/i);
      expect(html, file).not.toMatch(/user-scalable\s*=\s*["']?no/i);
      expect(html, file).not.toMatch(/maximum-scale\s*=\s*["']?1(?:\.0)?["'\s/>]/i);
      const h1 = [...html.matchAll(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi)];
      expect(h1, file).toHaveLength(1);
    }
  });

  it('keeps homepage SEO metadata specific and indexable', () => {
    const html = readRepo('index.html');
    const title = html.match(/<title>([^<]*)<\/title>/)?.[1] ?? '';
    const description = html.match(/<meta\s+name="description"\s+content="([^"]*)"/)?.[1] ?? '';
    expect(title).toContain('UUID Generator');
    expect(title.length).toBeGreaterThanOrEqual(15);
    expect(title.length).toBeLessThanOrEqual(70);
    expect(description.length).toBeGreaterThanOrEqual(50);
    expect(description.length).toBeLessThanOrEqual(160);
    expect(description.toLowerCase()).toContain('browser');
    expect(html).toMatch(/<link\s+rel="canonical"\s+href="https:\/\/uuidgen\.othrys\.be\/"/);
    expect(html).toContain('<meta name="robots" content="index, follow"');
    expect(html).toContain('<meta property="og:title"');
    expect(html).toContain('<meta property="og:description"');
    expect(html).toContain('<meta property="og:url" content="https://uuidgen.othrys.be/"');
    expect(html).toContain('<meta charset="UTF-8"');
  });

  it('exposes the homepage landmarks and named controls WCAG requires', () => {
    const html = readRepo('index.html');
    expect(html).toMatch(/<a\s+href="#main-content"[^>]*>[\s\S]*?<\/a>/);
    expect(html).toMatch(/<main\b[^>]*\bid="main-content"/);
    const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)];
    expect(buttons.length).toBeGreaterThan(0);
    for (const [, attrs, inner] of buttons) {
      const aria = /aria-label\s*=\s*"([^"]+)"/i.exec(attrs)?.[1]?.trim() ?? '';
      const text = inner.replace(/<[^>]+>/g, '').replace(/&[a-z]+;/gi, 'x').trim();
      expect(aria || text).not.toBe('');
    }
    for (const [, attrs] of html.matchAll(/<img\b([^>]*)>/gi)) {
      const named = /\balt="/i.test(attrs) || /aria-hidden="true"/i.test(attrs);
      expect(named).toBe(true);
    }
  });

  it('contains no Rule 9 anti-ad claims in HTML copy or metadata', () => {
    for (const file of htmlFiles) {
      const html = readFileSync(file, 'utf-8');
      for (const pattern of FORBIDDEN_AD_CLAIMS) {
        expect(html, `${file} matched ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it('does not ship executable inline scripts under the strict script-src policy', () => {
    for (const file of htmlFiles) {
      const html = readFileSync(file, 'utf-8');
      const opens = [...html.matchAll(/<script\b([^>]*)>/gi)];
      expect(opens.length, file).toBeGreaterThan(0);
      for (const [, attrs] of opens) {
        const jsonLd = /type\s*=\s*["']application\/ld\+json["']/i.test(attrs);
        const sourced = /\bsrc\s*=\s*["'][^"']+["']/i.test(attrs);
        expect(jsonLd || sourced, `${file} has an inline script`).toBe(true);
      }
    }
  });
});

describe('malformed input and unicode output escaping', () => {
  beforeAll(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }),
    });
    document.body.innerHTML = `
      <textarea id="app-input"></textarea>
      <div id="output-region"><div class="output-placeholder">Output results will appear here in real-time.</div></div>
      <button id="action-process" type="button">Run UUID Generator</button>
      <button id="action-clear" type="button">Clear</button>
      <button id="action-copy" type="button">Copy Output</button>
      <div id="toast-container"></div>
    `;
    document.dispatchEvent(new Event('DOMContentLoaded'));
  });

  it('treats whitespace-only input, including nbsp, as empty', () => {
    const input = document.getElementById('app-input') as HTMLTextAreaElement;
    const output = document.getElementById('output-region') as HTMLElement;
    input.value = ' \n\t\u00a0';
    document.getElementById('action-process')?.click();
    expect(output.querySelector('.output-placeholder')).not.toBeNull();
    expect(document.getElementById('toast-container')?.textContent).toContain('Please enter input to process.');
  });

  it('escapes markup breakout, quotes, and unicode before writing innerHTML', () => {
    const input = document.getElementById('app-input') as HTMLTextAreaElement;
    const output = document.getElementById('output-region') as HTMLElement;
    const payload = `</pre><script>alert(1)</script><img src=x onerror=alert(1)>\n"quoted" & 'apos' café 🔐 <b>中文`;
    input.value = payload;
    document.getElementById('action-process')?.click();
    expect(output.querySelector('script')).toBeNull();
    expect(output.querySelector('img')).toBeNull();
    expect(output.innerHTML.toLowerCase()).not.toContain('<script');
    expect(output.innerHTML).not.toContain('<img');
    expect(output.innerHTML).not.toContain('<b>');
    expect(output.textContent).toContain(payload);
    expect(output.textContent).toContain('🔐');
    expect(output.textContent).toContain('中文');
  });

  it('escapes a long run of angle brackets without dropping characters', () => {
    const input = document.getElementById('app-input') as HTMLTextAreaElement;
    const output = document.getElementById('output-region') as HTMLElement;
    const payload = `${'<'.repeat(4000)}${'&'.repeat(10)}${'>'.repeat(20)}`;
    input.value = payload;
    document.getElementById('action-process')?.click();
    expect(output.innerHTML.match(/&lt;/g)?.length).toBe(4000);
    expect(output.innerHTML.match(/&amp;/g)?.length).toBe(10);
    expect(output.innerHTML.match(/&gt;/g)?.length).toBe(20);
    expect(output.textContent).toContain(payload);
  });

  it('processes a zero-width space as real input and clear resets the workspace', () => {
    const input = document.getElementById('app-input') as HTMLTextAreaElement;
    const output = document.getElementById('output-region') as HTMLElement;
    input.value = '\u200b';
    document.getElementById('action-process')?.click();
    expect(output.textContent).toContain('\u200b');
    document.getElementById('action-clear')?.click();
    expect(input.value).toBe('');
    expect(output.querySelector('.output-placeholder')).not.toBeNull();
  });

  it('copies the raw input, including unicode, and refuses an empty copy', async () => {
    const written: string[] = [];
    Object.assign(navigator, {
      clipboard: {
        writeText: async (value: string) => {
          written.push(value);
        },
      },
    });
    const input = document.getElementById('app-input') as HTMLTextAreaElement;
    input.value = '';
    document.getElementById('action-copy')?.click();
    expect(written).toHaveLength(0);
    expect(document.getElementById('toast-container')?.textContent).toContain('Nothing to copy.');

    input.value = 'café <script>alert(1)</script>';
    document.getElementById('action-copy')?.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(written).toEqual(['café <script>alert(1)</script>']);
  });
});
