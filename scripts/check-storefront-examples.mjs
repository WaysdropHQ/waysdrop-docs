#!/usr/bin/env node
/**
 * Checks the JSON examples of the Storefront pages against the API contract.
 *
 *   node scripts/check-storefront-examples.mjs --spec ../waysdrop-api-spec
 *
 * An example is checked when the line above its ```json block is
 *   a comment "contract: <name>" (an MDX comment)
 * where <name> is an operationId (its 2xx answer), a schema of
 * openapi/partner-api.yaml, or "webhook <event type>".
 * It also checks that every link between Storefront pages has a target.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const docs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const at = process.argv.indexOf("--spec");
const spec = path.resolve(at > 0 ? process.argv[at + 1] : path.join(docs, "../waysdrop-api-spec"));
const require = createRequire(path.join(spec, "scripts/x.js"));
const { parse } = require("./lib/yaml.js");
const { Validator } = require("./lib/jsonschema.js");

const file = path.join(spec, "openapi/partner-api.yaml");
const contract = parse(fs.readFileSync(file, "utf8"));
const operations = new Map(
    Object.values(contract.paths).flatMap((methods) =>
        Object.values(methods).flatMap((op) => (op?.operationId ? [[op.operationId, op]] : [])),
    ),
);

function schemaOf(name) {
    if (name.startsWith("webhook ")) {
        const at = path.join(spec, `schemas/webhooks/v2/${name.slice(8)}.v1.json`);
        return JSON.parse(fs.readFileSync(at, "utf8"));
    }
    const op = operations.get(name);
    if (op) {
        const ok = Object.keys(op.responses).find((status) => status.startsWith("2"));
        return op.responses[ok].content["application/json"].schema;
    }
    if (!contract.components.schemas[name]) throw new Error(`no operation or schema "${name}"`);
    return { $ref: `#/components/schemas/${name}` };
}

function problemsOf(name, value) {
    const schema = schemaOf(name);
    const own = name.startsWith("webhook ");
    const doc = own ? schema : { ...contract, "x-example": schema };
    const validator = new Validator(() => doc);
    validator.docs.set(file, doc);
    return validator.validate(value, file, own ? "" : "/x-example");
}

const pages = [
    "get-started/storefront.mdx",
    ...fs.readdirSync(path.join(docs, "storefront")).map((name) => `storefront/${name}`),
];
const EXAMPLE = /\{\/\* contract: (.+?) \*\/\}\n```json[^\n]*\n([\s\S]*?)\n```/g;
const failures = [];
let checked = 0;

for (const page of pages) {
    const text = fs.readFileSync(path.join(docs, page), "utf8");
    for (const [, name, json] of text.matchAll(EXAMPLE)) {
        checked += 1;
        try {
            const problems = problemsOf(name, JSON.parse(json));
            if (problems.length) failures.push(`${page}: ${name}: ${JSON.stringify(problems.slice(0, 3))}`);
        } catch (error) {
            failures.push(`${page}: ${name}: ${error.message}`);
        }
    }
}

const slug = (heading) =>
    heading.toLowerCase().replace(/[`*]/g, "").replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "-");
const anchors = (page) =>
    new Set(
        fs
            .readFileSync(path.join(docs, `${page}.mdx`), "utf8")
            .replace(/```[\s\S]*?```/g, "")
            .split("\n")
            .flatMap((line) => (/^#{2,4} /.test(line) ? [slug(line.replace(/^#+ /, ""))] : [])),
    );
let links = 0;
for (const page of pages) {
    const text = fs.readFileSync(path.join(docs, page), "utf8");
    for (const [, target, anchor] of text.matchAll(/(?:\]\(|href=")(\/[\w/-]+|(?=#))(?:#([\w-]+))?[)"]/g)) {
        links += 1;
        const to = (target || `/${page.replace(/\.mdx$/, "")}`).slice(1);
        if (!fs.existsSync(path.join(docs, `${to}.mdx`))) failures.push(`${page}: no page /${to}`);
        else if (anchor && !anchors(to).has(anchor)) failures.push(`${page}: no heading /${to}#${anchor}`);
    }
}

for (const failure of failures) console.error(failure);
console.log(`${checked} examples and ${links} links checked, ${failures.length} wrong`);
process.exitCode = failures.length || !checked ? 1 : 0;
