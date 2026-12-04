import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { API_ERROR_CODES, DEFAULT_BASE_URL, ENDPOINTS, VERSION, type Post } from "../src/index.js";
import { makeClient, methodOf, stubFetch } from "./helpers.js";

const root = (file: string) => fileURLToPath(new URL(`../../${file}`, import.meta.url));
const readText = (file: string) => readFileSync(root(file), "utf8");

interface Parameter {
  name: string;
  in: string;
  required?: boolean;
}
interface Operation {
  operationId: string;
  parameters: Parameter[];
  "x-units": number | string;
  "x-page-size"?: number;
  responses: Record<string, { content?: { "application/json": { example?: unknown } }; $ref?: string }>;
}
interface Spec {
  openapi: string;
  servers: { url: string }[];
  security: Record<string, string[]>[];
  paths: Record<string, Record<string, Operation>>;
  components: {
    securitySchemes: Record<string, { type: string; in: string; name: string }>;
    responses: Record<string, { content: { "application/json": { schema: { properties: { code: { enum: string[] } } } } } }>;
  };
}

const spec = JSON.parse(readText("openapi.json")) as Spec;
const specPaths = Object.keys(spec.paths);
const get = (path: string): Operation => {
  const op = spec.paths[path]?.["get"];
  if (!op) throw new Error(`no GET ${path} in the spec`);
  return op;
};

/* -------------------------------------------------------------------------- */
/* Method table against the spec                                               */
/* -------------------------------------------------------------------------- */

test("the spec is OpenAPI 3.1 with 47 paths: 46 data endpoints and account", () => {
  assert.equal(spec.openapi, "3.1.0");
  assert.equal(specPaths.length, 47);
  assert.ok(specPaths.includes("/account"));
});

test("every path of the spec has one method, and every method has a path of the spec", () => {
  const tablePaths = ENDPOINTS.map((e) => e.path);
  assert.deepEqual([...tablePaths].sort(), [...specPaths].sort());
  assert.equal(new Set(tablePaths).size, tablePaths.length, "a path is listed twice");
});

test("method names are unique", () => {
  const names = ENDPOINTS.map((e) => e.method);
  assert.equal(new Set(names).size, names.length);
});

test("every method of the table is a function on the client", () => {
  const client = makeClient(stubFetch({}).fetch);
  for (const e of ENDPOINTS) {
    assert.equal(typeof methodOf(client, e.method), "function", e.method);
  }
});

test("the client has no call that is not in the table", () => {
  const client = makeClient(stubFetch({}).fetch) as unknown as Record<string, unknown>;
  const listed = new Set(ENDPOINTS.map((e) => e.method));
  const found: string[] = [];
  for (const [name, value] of Object.entries(client)) {
    if (typeof value === "function") found.push(name);
    else if (value !== null && typeof value === "object") {
      for (const [inner, fn] of Object.entries(value)) {
        if (typeof fn === "function") found.push(`${name}.${inner}`);
        else if (fn !== null && typeof fn === "object") {
          for (const [leaf, f] of Object.entries(fn)) if (typeof f === "function") found.push(`${name}.${inner}.${leaf}`);
        }
      }
    }
  }
  // `paginate` is a method of the class, not an own property, so it is not in `found`.
  for (const name of found) assert.ok(listed.has(name as never), `${name} is on the client but not in the table`);
});

test("every operation is a GET that takes the key in X-Api-Key", () => {
  for (const [path, item] of Object.entries(spec.paths)) {
    assert.deepEqual(Object.keys(item), ["get"], path);
  }
  assert.deepEqual(spec.components.securitySchemes["ApiKey"], { type: "apiKey", in: "header", name: "X-Api-Key" });
  assert.deepEqual(spec.security, [{ ApiKey: [] }]);
});

test("the default base URL is the server of the spec", () => {
  assert.equal(spec.servers[0]?.url, DEFAULT_BASE_URL);
});

test("a method is marked paged exactly when the spec gives its endpoint a cursor parameter", () => {
  for (const e of ENDPOINTS) {
    const hasCursor = get(e.path).parameters.some((p) => p.name === "cursor");
    assert.equal(e.paged, hasCursor, e.method);
  }
});

test("every parameter of the spec is a query parameter", () => {
  for (const path of specPaths) {
    for (const p of get(path).parameters) assert.equal(p.in, "query", `${path} ${p.name}`);
  }
});

test("each method calls its path with the parameters of the spec, and no others", async () => {
  for (const e of ENDPOINTS) {
    const names = get(e.path).parameters.map((p) => p.name);
    const params = Object.fromEntries(names.map((n) => [n, `value of ${n}`]));

    const { fetch, calls } = stubFetch({ body: {} });
    const client = makeClient(fetch);
    const call = methodOf(client, e.method);
    // `account` takes no parameters; every other method takes the object.
    await (names.length === 0 ? call() : call(params));

    assert.equal(calls.length, 1, e.method);
    const url = new URL(calls[0]!.url);
    assert.equal(url.origin + url.pathname, `https://storiesfly.com/api/v1${e.path}`, e.method);
    assert.deepEqual([...url.searchParams.keys()].sort(), [...names].sort(), e.method);
    for (const n of names) assert.equal(url.searchParams.get(n), `value of ${n}`, `${e.method} ${n}`);
  }
});

test("every 200 example of the spec comes back from its method unchanged, with the meta of the headers", async () => {
  for (const e of ENDPOINTS) {
    const ok = get(e.path).responses["200"];
    const example = ok?.content?.["application/json"].example;
    assert.ok(example !== undefined, `${e.path} has no 200 example`);

    const { fetch } = stubFetch({ body: example, headers: { "x-units-charged": "1", "x-request-id": "req_spec" } });
    const call = methodOf(makeClient(fetch), e.method);
    const names = get(e.path).parameters.map((p) => p.name);
    const result = (await (names.length === 0 ? call({ withMeta: true }) : call(Object.fromEntries(names.map((n) => [n, "x"])), { withMeta: true }))) as {
      data: unknown;
      meta: { requestId: string };
    };
    assert.deepEqual(result.data, example, e.method);
    assert.equal(result.meta.requestId, "req_spec");
  }
});

test("the units of the spec: 1 for a data call, 0 for account, and the share-link note on resolve", () => {
  for (const e of ENDPOINTS) {
    const units = get(e.path)["x-units"];
    if (e.method === "account") assert.equal(units, 0);
    else if (e.method === "resolve") assert.equal(units, "1, or 2 for share links");
    else if (e.method === "download") assert.equal(units, 1);
    else assert.equal(units, 1, e.method);
  }
});

test("operation ids are identifiers: letters, digits and underscores, no hyphens, and unique", () => {
  const ids = specPaths.map((path) => get(path).operationId);
  for (const id of ids) assert.match(id, /^[A-Za-z_][A-Za-z0-9_]*$/);
  assert.equal(new Set(ids).size, ids.length, "an operation id is used twice");
});

test("x-page-size is on paged endpoints only, and the README table shows it", () => {
  const sized: Record<string, number> = {};
  for (const e of ENDPOINTS) {
    const size = get(e.path)["x-page-size"];
    if (size === undefined) continue;
    assert.ok(e.paged, `${e.method} has a page size but takes no cursor`);
    assert.ok(Number.isInteger(size) && size > 0, `${e.method} page size ${size}`);
    sized[e.method] = size;
  }
  // The README names the sizes the spec fixes; if the spec fixes another one, this fails until the README does too.
  assert.deepEqual(sized, { "user.posts": 9, "user.followers": 25, "user.following": 25 });

  const readme = readText("README.md");
  for (const e of ENDPOINTS) {
    const size = get(e.path)["x-page-size"];
    const row = readme.split("\n").find((line) => line.includes(`| \`GET ${e.path}\` |`));
    assert.ok(row, `README.md has no row for ${e.path}`);
    if (size === undefined) assert.ok(!row.includes("up to"), `${e.method}: the spec gives no page size`);
    else assert.ok(row.includes(`| yes, up to ${size} |`), `${e.method}: README row lacks "yes, up to ${size}"`);
  }
});

/** Every key of `Post`. The type makes the compiler fail when a key is missing here or is not on `Post`. */
const POST_KEYS: { [K in keyof Post]-?: true } = {
  id: true,
  shortcode: true,
  url: true,
  owner: true,
  taken_at: true,
  taken_at_iso: true,
  caption: true,
  media_type: true,
  pinned: true,
  thumbnail_url: true,
  media: true,
  likes: true,
  comments: true,
  shares: true,
  reposts: true,
  views: true,
  saves: true,
  video_duration: true,
  counts_hidden: true,
};

const example = (path: string): unknown => get(path).responses["200"]?.content?.["application/json"].example;

test("GET /post returns a whole post: the shape of an item of user.posts, which is the Post type", () => {
  const post = example("/post") as Record<string, unknown>;
  const listed = (example("/user/posts") as { posts: Record<string, unknown>[] }).posts[0]!;
  const keys = Object.keys(POST_KEYS).sort();

  assert.deepEqual(Object.keys(post).sort(), keys);
  assert.deepEqual(Object.keys(listed).sort(), keys);

  const media = (post["media"] as Record<string, unknown>[])[0]!;
  assert.deepEqual(Object.keys(media).sort(), ["height", "id", "image_url", "type", "video_duration", "video_url", "width"]);
});

test("every other list of posts carries the same post shape", () => {
  const keys = Object.keys(POST_KEYS).sort();
  for (const path of ["/user/reels", "/user/tagged", "/user/pinned", "/user/reposts", "/hashtag/posts", "/location/posts", "/search/reels", "/search/top"]) {
    const body = example(path) as { posts?: Record<string, unknown>[] };
    const first = body.posts?.[0];
    assert.ok(first, `${path} example has no post`);
    assert.deepEqual(Object.keys(first).sort(), keys, path);
  }
});

test("every error code of the spec is one the client knows", () => {
  const known = new Set<string>(API_ERROR_CODES);
  const inSpec = new Set<string>();
  for (const response of Object.values(spec.components.responses)) {
    for (const code of response.content["application/json"].schema.properties.code.enum) inSpec.add(code);
  }
  // Nine since November 2026: the API no longer sends `telegram_required`, which the client keeps only for old code.
  assert.ok(inSpec.size >= 9);
  assert.ok(!inSpec.has("telegram_required"));
  for (const code of inSpec) assert.ok(known.has(code), `${code} is in the spec but not in API_ERROR_CODES`);
});

/* -------------------------------------------------------------------------- */
/* README and package                                                          */
/* -------------------------------------------------------------------------- */

test("the method table of the README is what the spec and the client's table give", async () => {
  const script = new URL("../../scripts/readme-table.mjs", import.meta.url).href;
  const generator = (await import(script)) as {
    renderTable(spec: unknown, endpoints: readonly unknown[]): string;
    withTable(readme: string, table: string): string;
  };
  const readme = readText("README.md");
  const expected = generator.withTable(readme, generator.renderTable(spec, ENDPOINTS));
  assert.equal(readme, expected, "README.md method table is out of date: run `npm run readme:sync`");
});

test("the README table has a row for every path of the spec, with its units", () => {
  const readme = readText("README.md");
  for (const path of specPaths) {
    const units = String(get(path)["x-units"]);
    assert.ok(readme.includes(`| \`GET ${path}\` | ${units} |`), `README.md has no row for ${path} with ${units} units`);
  }
});

test("the version in the code is the version in package.json", () => {
  const pkg = JSON.parse(readText("package.json")) as { version: string };
  assert.equal(VERSION, pkg.version);
  assert.equal(pkg.version, "1.2.0");
});

test("the changelog has an entry for this version", () => {
  assert.match(readText("CHANGELOG.md"), new RegExp(`^## \\[?${VERSION.replaceAll(".", "\\.")}\\]?`, "m"));
});
